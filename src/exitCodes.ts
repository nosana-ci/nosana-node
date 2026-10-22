/**
 * How the node asks the auto-update wrapper for another process, and for a
 * version to be installed. Keep in sync with `auto-update/src/index.ts`.
 *
 * The node always leaves with RESPAWN_EXIT_CODE. Every wrapper ever deployed
 * reinstalls and respawns on it, and stops on anything else, so it is the one
 * code that never takes the node down. What the node wanted (an update or a
 * plain restart, in the job loop or not, which version) travels as an
 * `ExitRequest` over IPC when the wrapper opened a channel; wrappers without
 * one treat every exit as an update, which is the old behaviour.
 *
 * A wrapper new enough installs a version while the node runs (`requestInstall`),
 * so the exit for an update costs the node's restart alone and nothing waits
 * on a registry.
 */
export const RESPAWN_EXIT_CODE = 129;

/** How long the wrapper is given to take the message before leaving anyway. */
const SEND_DEADLINE_MS = 2 * 1000;

/**
 * How long an install is given before the node leaves without the answer,
 * and has the wrapper install the way every wrapper does, with no node running.
 */
const INSTALL_DEADLINE_MS = 30 * 60 * 1000;

/** Set by the wrapper on the process that replaces a node in the job loop. */
export const IN_JOB_LOOP_ENV = 'NOSANA_NODE_IN_JOB_LOOP';

/**
 * Set to `true` by a wrapper that installs on request (`InstallRequest`). An
 * older wrapper ignores the request, so a node only waits for an answer when
 * this says one comes.
 */
export const WRAPPER_INSTALLS_ENV = 'NOSANA_NODE_WRAPPER_INSTALLS';

/**
 * Sent to the wrapper before exiting. Add fields freely; a wrapper ignores
 * what it does not know. A wrapper that does not know a `type` treats the
 * exit as an update, so a new type must be safe to handle that way.
 */
export type ExitRequest =
  | { type: 'update'; inJobLoop: boolean; requestedVersion: string }
  | { type: 'restart'; inJobLoop: boolean };

/**
 * Sent to the wrapper while the node runs: install this version beside the
 * running one, and answer with an `InstallResult` once it is in (or not).
 */
export type InstallRequest = { type: 'install'; version: string };

/** The wrapper's answer to an `InstallRequest`, `error` saying why not. */
export type InstallResult = {
  type: 'installed';
  version: string;
  ok: boolean;
  error?: string;
};

function isInstallResult(message: unknown): message is InstallResult {
  const result = message as Partial<InstallResult> | null;
  return (
    typeof result === 'object' &&
    result !== null &&
    result.type === 'installed' &&
    typeof result.version === 'string' &&
    typeof result.ok === 'boolean'
  );
}

/**
 * Ask the wrapper for another process. Tells it over IPC when there is a
 * channel, then exits with RESPAWN_EXIT_CODE either way. Never resolves.
 */
export function requestExit(request: ExitRequest): Promise<never> {
  return new Promise<never>(() => {
    // Nothing calls back when the channel went with the wrapper.
    setTimeout(() => process.exit(RESPAWN_EXIT_CODE), SEND_DEADLINE_MS);

    if (process.send) {
      // Exiting before the message is flushed can drop it.
      process.send(request, undefined, undefined, () =>
        process.exit(RESPAWN_EXIT_CODE),
      );
    } else {
      process.exit(RESPAWN_EXIT_CODE);
    }
  });
}

/**
 * Ask the wrapper to install `version` beside the running node, so that the
 * exit that follows (requestExit, an update) only restarts the node into it.
 * Resolves with the wrapper's answer, or undefined when none is to be had: a
 * wrapper that does not install on request, no channel, or no answer in
 * time. The exit then has the wrapper install, as every wrapper does.
 */
export function requestInstall(
  version: string,
): Promise<InstallResult | undefined> {
  if (!process.connected || process.env[WRAPPER_INSTALLS_ENV] !== 'true') {
    return Promise.resolve(undefined);
  }

  return new Promise((resolve) => {
    const done = (result: InstallResult | undefined) => {
      clearTimeout(deadline);
      process.off('message', onMessage);
      resolve(result);
    };
    const onMessage = (message: unknown) => {
      if (isInstallResult(message) && message.version === version) done(message);
    };
    const deadline = setTimeout(() => done(undefined), INSTALL_DEADLINE_MS);

    process.on('message', onMessage);
    const request: InstallRequest = { type: 'install', version };
    process.send?.(request);
  });
}
