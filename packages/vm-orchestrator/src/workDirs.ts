import fs from 'fs/promises';
import path from 'path';

import { describeError, pathExists } from './util.js';

/** Work dirs are `<workRoot>/nosana-vm-<random>`. */
export const WORK_DIR_PREFIX = 'nosana-vm-';
/** The qcow2 overlay in a VM's work dir, over the (immutable) base image. */
export const OVERLAY_FILE = 'overlay.qcow2';
/** The VM's serial console, as VmStateManager keeps it in the work dir. */
export const VM_CONSOLE_LOG = 'console.log';

/**
 * A VM work dir with no record is left alone this long after it last changed:
 * a co-tenant node sharing the work root may be booting it, its QEMU not
 * spawned yet.
 */
const ORPHAN_WORKDIR_MIN_AGE_MS = 10 * 60 * 1000;

/** The files in one VM's work dir. */
export interface WorkDirPaths {
  /** The work dir itself. */
  workdir: string;
  /** The qcow2 overlay the VM boots from. */
  overlay: string;
  /** The cloud-init NoCloud seed ISO, packed from `userData` and `metaData`. */
  seedIso: string;
  /** cloud-init user-data: the files written into the guest. */
  userData: string;
  /** cloud-init meta-data: the instance id. */
  metaData: string;
  /** QEMU's QMP control socket. */
  qmpSocket: string;
  /** QEMU's serial console socket. */
  serialSocket: string;
  /** QEMU's own output. */
  qemuLog: string;
  /** The vsock bridge's output. */
  bridgeLog: string;
  /** The guest's serial console, streamed by VmStateManager. */
  consoleLog: string;
}

/** Lists every running process's command line; undefined when they cannot be listed. */
export type CommandLinesLike = () => Promise<string[] | undefined>;

/** The paths of the files in a VM work dir. */
export function workDirPaths(workdir: string): WorkDirPaths {
  return {
    workdir,
    overlay: path.join(workdir, OVERLAY_FILE),
    seedIso: path.join(workdir, 'seed.iso'),
    userData: path.join(workdir, 'user-data'),
    metaData: path.join(workdir, 'meta-data'),
    qmpSocket: path.join(workdir, 'qmp.sock'),
    serialSocket: path.join(workdir, 'serial.sock'),
    qemuLog: path.join(workdir, 'qemu.log'),
    bridgeLog: path.join(workdir, 'bridge.log'),
    consoleLog: path.join(workdir, VM_CONSOLE_LOG),
  };
}

/** Make a fresh VM work dir under `workRoot`. */
export async function makeWorkDir(workRoot: string): Promise<WorkDirPaths> {
  return workDirPaths(await fs.mkdtemp(path.join(workRoot, WORK_DIR_PREFIX)));
}

/**
 * Remove a VM work dir. Refuses anything not named like one, so a bad record
 * can never point it elsewhere.
 */
export async function removeWorkDir(workdir: string): Promise<void> {
  if (!path.basename(workdir).startsWith(WORK_DIR_PREFIX)) {
    throw new Error(`not a VM work dir: ${workdir}`);
  }
  await fs.rm(workdir, { recursive: true, force: true });
}

/**
 * Remove every VM work dir under `workRoot` that a node booted but never
 * recorded: not in `keep`, with an overlay (the image cache has none), last
 * changed at least {@link ORPHAN_WORKDIR_MIN_AGE_MS} ago, and named by no
 * running process (`<dir>/` in its command line). The processes are listed
 * once, and only when there is something to remove; when they cannot be
 * listed, nothing is removed. A dir that will not go is logged and left.
 */
export async function sweepWorkDirs(
  workRoot: string,
  keep: string[],
  listCommandLines: CommandLinesLike,
): Promise<void> {
  const kept = new Set(keep.map((dir) => path.resolve(dir)));
  const names = await fs.readdir(workRoot).catch(() => [] as string[]);
  let commandLines: string[] | undefined;
  for (const name of names) {
    const dir = path.join(workRoot, name);
    if (!(await isUnrecordedWorkDir(dir, kept))) continue;
    commandLines ??= await listCommandLines();
    if (!commandLines) return;
    if (commandLines.some((line) => line.includes(`${dir}/`))) continue;
    await removeWorkDir(dir).catch((error) =>
      console.error(`Failed to remove VM work dir ${dir}: ${describeError(error).message}`),
    );
  }
}

/** Is `dir` a VM work dir, not in `kept`, that has not changed for a while? */
async function isUnrecordedWorkDir(dir: string, kept: Set<string>): Promise<boolean> {
  if (!path.basename(dir).startsWith(WORK_DIR_PREFIX)) return false;
  if (kept.has(path.resolve(dir))) return false;
  if (!(await pathExists(path.join(dir, OVERLAY_FILE)))) return false;
  const changedMs = (await fs.stat(dir).catch(() => undefined))?.mtimeMs;
  return changedMs !== undefined && Date.now() - changedMs >= ORPHAN_WORKDIR_MIN_AGE_MS;
}
