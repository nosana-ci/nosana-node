import chalk from 'chalk';
import { execFile, spawn, type ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import fs from 'fs/promises';
import ora from 'ora';
import path from 'path';
import os from 'os';

type SpawnParameters = Parameters<typeof spawn>;

/**
 * How the node asks for another process. Keep in sync with `src/exitCodes.ts`.
 *
 * The node exits with RESPAWN_EXIT_CODE and, when it is new enough, first
 * sends an `ExitRequest` over IPC saying what it wants. The message wins when
 * there is one; without one (an older node, or a type this wrapper does not
 * know) the exit counts as an update, which is what every wrapper has always
 * done with this code. Any other code ends this wrapper too.
 */
type ExitRequest =
  | { type: 'update'; inJobLoop: boolean; requestedVersion?: string }
  | { type: 'restart'; inJobLoop: boolean };

/**
 * The node, still running, asking for a version to be installed beside it,
 * and this wrapper's answer. The node then leaves for it with an `update`
 * exit, which finds it installed, so the node is down for its restart alone.
 */
type InstallRequest = { type: 'install'; version: string };
type InstallResult = {
  type: 'installed';
  version: string;
  ok: boolean;
  error?: string;
};

const RESPAWN_EXIT_CODE = 129;

/** Handed to the node replacing one that was in the job loop. */
const IN_JOB_LOOP_ENV = 'NOSANA_NODE_IN_JOB_LOOP';

/** Tells the node this wrapper answers an `InstallRequest`. */
const WRAPPER_INSTALLS_ENV = 'NOSANA_NODE_WRAPPER_INSTALLS';

/** Spacing between restarts, so a node that cannot start does not hot loop. */
const RESTART_DELAY_S = 60;

/**
 * Where versions are installed: an npm prefix each, `<dir>/<version>`, with
 * the node at `bin/nosana-node`. One version is installed while another runs,
 * and the running one is never touched: npm moves the package it replaces
 * away for the whole of an install, and a node whose files went would fail
 * at its first lazy read. Versions other than the running one are removed
 * before each start.
 */
const INSTALL_DIR =
  process.env.NOSANA_NODE_INSTALL_DIR ?? path.join(os.homedir(), '.nosana-node');

/** The package inside a prefix, where npm puts a global install. */
const PACKAGE_DIR = path.join('lib', 'node_modules', '@nosana', 'node');

const REQUESTED_VERSION = process.env.NOSANA_NODE_VERSION;

/**
 * A version pinned with NOSANA_NODE_VERSION: the only one ever run. `next`
 * does not pin: it follows the release candidates, updates and all.
 */
const PINNED_VERSION = REQUESTED_VERSION === 'next' ? undefined : REQUESTED_VERSION;

/**
 * Signals that mean "stop", forwarded to the node. They cannot reach it any
 * other way: `detached` puts the node in its own session, and this wrapper is
 * PID 1 in the container, where the kernel ignores default signal
 * dispositions. Without forwarding, `docker stop` waits out its grace period,
 * SIGKILLs PID 1, and the node dies with the PID namespace — never asked to
 * shut down gracefully.
 */
const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/** An installed version, and the node to run it with. */
type Installed = { version: string; bin: string };

/** The running node, while there is one. */
let currentChild: ChildProcess | undefined;

/** Set once a stop signal arrives, so the loop stops respawning. */
let stopSignal: NodeJS.Signals | undefined;

for (const signal of STOP_SIGNALS) {
  process.on(signal, () => {
    stopSignal = signal;
    // No node running (installing, or in the restart delay): nothing to wind
    // down, leave like a process the signal actually killed would.
    if (!currentChild) process.exit(128 + os.constants.signals[signal]);
    currentChild.kill(signal);
  });
}

const sleep = (seconds: number) =>
  new Promise((resolve) => setTimeout(resolve, seconds * 1000));

/**
 * A directory of `nosana-node-<version>.tgz` files that stand in for the
 * registry for those versions, so a build that was never published can be
 * installed. See seed.Dockerfile.
 */
const TARBALL_DIR = process.env.NOSANA_NODE_TARBALL_DIR;

/** The tarball for the version when there is one, else the registry. */
function packageSpec(version?: string) {
  if (TARBALL_DIR && version) {
    const tarball = path.join(TARBALL_DIR, `nosana-node-${version}.tgz`);
    if (existsSync(tarball)) return tarball;
  }
  return `@nosana/node${version ? '@' + version : ''}`;
}

/** The install of `version`, if it is there. */
function installed(version: string): Installed | undefined {
  const bin = path.join(INSTALL_DIR, version, 'bin', 'nosana-node');
  return existsSync(bin) ? { version, bin } : undefined;
}

function npm(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      'npm',
      args,
      { maxBuffer: 16 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) return resolve();
        const detail = stderr.trim().split('\n').slice(-5).join('\n');
        reject(new Error(`npm ${args.join(' ')} failed: ${error.message}\n${detail}`));
      },
    );
  });
}

/**
 * Installs the version (latest when omitted, a dist-tag allowed) into its own
 * prefix, through a staging one renamed into place once complete: a prefix
 * that is there is a whole install. A version installed before is replaced.
 */
async function install(version?: string): Promise<Installed> {
  const staging = path.join(INSTALL_DIR, `.installing-${process.pid}-${Date.now()}`);
  try {
    await npm(['install', '-g', '--prefix', staging, packageSpec(version)]);
    const manifest = await fs.readFile(
      path.join(staging, PACKAGE_DIR, 'package.json'),
      'utf8',
    );
    const { version: installedVersion } = JSON.parse(manifest) as { version: string };
    const prefix = path.join(INSTALL_DIR, installedVersion);
    await fs.rm(prefix, { recursive: true, force: true });
    await fs.rename(staging, prefix);
    return { version: installedVersion, bin: path.join(prefix, 'bin', 'nosana-node') };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Installs run one at a time, whoever asks: the node, or the loop below. */
let installs: Promise<unknown> = Promise.resolve();
function queueInstall(version?: string): Promise<Installed> {
  const next = installs.then(
    () => install(version),
    () => install(version),
  );
  installs = next.catch(() => undefined);
  return next;
}

/** Installs with a spinner, for when no node writes to the terminal. */
async function installShowingProgress(
  action: string,
  version?: string,
): Promise<Installed> {
  const spinner = ora(chalk.cyan(`${action} ${packageSpec(version)}`)).start();
  try {
    const result = await queueInstall(version);
    spinner.succeed(chalk.cyan(`${action} ${packageSpec(version)}: ${result.version}`));
    return result;
  } catch (error) {
    spinner.fail();
    throw error;
  }
}

/**
 * Installs, or keeps `current` when that fails, after the restart delay: a
 * registry that is down is no reason to leave a node that runs unstarted.
 */
async function installOrKeep(
  action: string,
  version: string | undefined,
  current: Installed,
): Promise<Installed> {
  try {
    return await installShowingProgress(action, version);
  } catch (error) {
    console.error(
      chalk.red(
        `${(error as Error).message}\nCarrying on with ${current.version} in ${RESTART_DELAY_S} seconds.`,
      ),
    );
    await sleep(RESTART_DELAY_S);
    return current;
  }
}

/** Removes every version installed but `current`'s. */
async function removeOtherVersions(current: Installed): Promise<void> {
  const entries = await fs.readdir(INSTALL_DIR).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter((entry) => !entry.startsWith('.') && entry !== current.version)
      .map((entry) =>
        fs
          .rm(path.join(INSTALL_DIR, entry), { recursive: true, force: true })
          .catch(() => undefined),
      ),
  );
}

/**
 * The node asked for a version while it runs: installed, unless it is there
 * already, and answered. No spinner, the node has the terminal.
 */
async function installOnRequest(
  child: ChildProcess,
  { version }: InstallRequest,
): Promise<void> {
  const result: InstallResult = { type: 'installed', version, ok: true };

  if (PINNED_VERSION) {
    result.ok = false;
    result.error = `this wrapper is pinned to @nosana/node@${PINNED_VERSION}`;
  } else if (!installed(version)) {
    console.log(chalk.cyan(`Installing ${packageSpec(version)} for the node to switch to`));
    try {
      await queueInstall(version);
      console.log(chalk.cyan(`Installed @nosana/node@${version}`));
    } catch (error) {
      result.ok = false;
      result.error = (error as Error).message;
      console.error(chalk.red(result.error));
    }
  }

  // Gone meanwhile: its exit finds whatever was installed.
  if (child.connected) child.send(result);
}

async function nosanaCLIRunner() {
  await fs.mkdir(INSTALL_DIR, { recursive: true });

  // NOSANA_NODE_INITIAL_VERSION only affects the first install; unlike
  // NOSANA_NODE_VERSION it does not pin, so the node still updates to latest
  // afterwards. For exercising the update cycle: seed an older version and let
  // the node request the update. A node new enough reads it too, and defers
  // its startup version check to the job loop while it is that version.
  let current = await installShowingProgress(
    'Installing',
    REQUESTED_VERSION ?? process.env.NOSANA_NODE_INITIAL_VERSION,
  );

  let inJobLoop = false;

  for (; ;) {
    await removeOtherVersions(current);

    console.log(chalk.green(`Starting Nosana Node ${current.version}`));
    const exit = await spawnPromise(current.bin, process.argv.slice(2), {
      cwd: process.cwd(),
      detached: true,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: {
        ...process.env,
        [IN_JOB_LOOP_ENV]: inJobLoop ? 'true' : '',
        [WRAPPER_INSTALLS_ENV]: 'true',
      },
    });

    // A stop was asked of this wrapper and forwarded; however the node then
    // chose to leave — even asking for an update — it is not respawned.
    if (stopSignal) return exit.code;

    // Only a node that left with the respawn code is asking for another: a note
    // that outlived any other exit, a signal among them, is not an ask.
    const request: ExitRequest | undefined =
      exit.code === RESPAWN_EXIT_CODE
        ? exit.request ?? { type: 'update', inJobLoop: false }
        : undefined;
    if (!request) return exit.code;

    // An install the node asked for may still be going; see what it leaves.
    await installs;

    switch (request.type) {
      case 'update': {
        if (PINNED_VERSION) {
          throw new Error(
            chalk.red(
              `Need newer @nosana/node version, but pinned to ${PINNED_VERSION}`,
            ),
          );
        }
        inJobLoop = request.inJobLoop;
        const target = request.requestedVersion;
        const ready = target ? installed(target) : undefined;
        if (ready) {
          console.log(chalk.yellow(`Switching to @nosana/node@${ready.version}.`));
          current = ready;
          break;
        }
        console.log(
          chalk.yellow(
            `New @nosana/node version ${target ? target + ' ' : ''}found.`,
          ),
        );
        current = await installOrKeep('Updating to', target ?? REQUESTED_VERSION, current);
        break;
      }
      case 'restart': {
        inJobLoop = request.inJobLoop;

        // Failing before the job loop is a setup problem a restart does not
        if (!inJobLoop) {
          console.log(
            chalk.yellow('Nosana Node stopped before running a job, shutting down.'),
          );
          return exit.code;
        }

        console.log(
          chalk.yellow(
            `Nosana Node stopped, restarting in ${RESTART_DELAY_S} seconds.`,
          ),
        );
        await sleep(RESTART_DELAY_S);

        // Reinstall on the way back up, to pick up a version published since.
        if (!PINNED_VERSION) {
          current = await installOrKeep('Installing latest', REQUESTED_VERSION, current);
        }
        break;
      }
      default: {
        // Compile error when a type is added to ExitRequest but not handled
        // here; falling through would respawn with no install and no delay.
        const unhandled: never = request;
        throw new Error(`Unhandled exit request ${JSON.stringify(unhandled)}`);
      }
    }
  }
}

function isExitRequest(message: unknown): message is ExitRequest {
  const type = (message as { type?: unknown })?.type;
  return type === 'update' || type === 'restart';
}

function isInstallRequest(message: unknown): message is InstallRequest {
  const request = message as Partial<InstallRequest> | null;
  return request?.type === 'install' && typeof request.version === 'string';
}

function spawnPromise(
  arg1: SpawnParameters[0],
  arg2: SpawnParameters[1],
  options: SpawnParameters[2],
): Promise<{ code: number; request?: ExitRequest }> {
  return new Promise((resolve) => {
    const child = spawn(arg1, arg2, options);
    currentChild = child;
    let request: ExitRequest | undefined;

    child.on('message', (message) => {
      if (isExitRequest(message)) request = message;
      else if (isInstallRequest(message)) void installOnRequest(child, message);
    });

    // A node that cannot be started (its install is broken) has no exit to
    // wait for; without this the wait would never end.
    child.on('error', (error) => {
      console.error(chalk.red(`Could not start the node: ${error.message}`));
      currentChild = undefined;
      resolve({ code: 1 });
    });

    // A node killed by a signal reports no code, and stopping it that way is
    // deliberate.
    child.on('exit', (code) => {
      currentChild = undefined;
      resolve({ code: code ?? 0, request });
    });
  });
}

// Carry the node's code, so what supervises this wrapper can tell a deliberate
// stop from a failure.
process.exit(await nosanaCLIRunner());
