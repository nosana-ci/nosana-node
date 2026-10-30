import fs from 'fs/promises';
import path from 'path';

import { QEMU_IMG_BINARY } from './hostTools.js';
import { cacheDirName, DISK_IMAGE_PATTERN, tryLockFile, type ReleaseLock } from './imageCache.js';
import { runForOutput, type RunForOutput } from './processes.js';
import { describeError, pathExists } from './util.js';
import { OVERLAY_FILE, WORK_DIR_PREFIX } from './workDirs.js';

export interface SweepVmImageCacheOptions {
  /** Runs `qemu-img info` (default: execFile); injectable for tests. */
  run?: RunForOutput;
  /** The qemu-img binary (default: `qemu-img` on the PATH). */
  qemuImgBinary?: string;
  /** Logs what the sweep removed or why it stopped. */
  log?: (message: string) => void;
}

/** What `qemu-img info --output=json` says about an overlay's backing file. */
interface QemuImgInfo {
  'backing-filename'?: string;
  'full-backing-filename'?: string;
}

/** The real paths of the base images the VM overlays back; undefined when unknown. */
type ScanBackingFiles = () => Promise<Set<string> | undefined>;

/**
 * Delete every cached image the host no longer needs: each image dir under
 * `cacheDir` whose image is not in `keep` (image references, as resolved) and
 * whose disk file backs no VM overlay under `workRoot`. Each dir's locks are
 * taken first (one held by a live process, a download or a boot, spares the
 * dir), the backing files are read again under them, and the dir is emptied;
 * the locks are released last. An overlay that cannot be read stops the
 * sweep: deleting nothing is the safe answer.
 */
export async function sweepVmImageCache(
  cacheDir: string,
  keep: string[],
  workRoot: string,
  opts: SweepVmImageCacheOptions = {},
): Promise<void> {
  const { run = runForOutput, qemuImgBinary = QEMU_IMG_BINARY, log } = opts;
  const scanBacked: ScanBackingFiles = () => scanBackingFiles(workRoot, run, qemuImgBinary, log);
  const candidates = await listCandidates(cacheDir, keep);
  // Nothing to delete: skip reading every VM overlay.
  if (candidates.length === 0) return;
  const backed = await scanBacked();
  if (!backed) return;
  for (const name of candidates) {
    await sweepImageDir(path.join(cacheDir, name), backed, scanBacked, log);
  }
}

/** The image dirs not in `keep`; [] when there is no cache. */
async function listCandidates(cacheDir: string, keep: string[]): Promise<string[]> {
  const keepDirs = new Set(keep.map(cacheDirName));
  const names = await fs.readdir(cacheDir).catch(() => [] as string[]);
  return names.filter((name) => !keepDirs.has(name));
}

/** Empty and remove one image dir unless a VM backs its image or a live process holds a lock. */
async function sweepImageDir(
  dir: string,
  backed: Set<string>,
  scanBacked: ScanBackingFiles,
  log: SweepVmImageCacheOptions['log'],
): Promise<void> {
  const files = await fs.readdir(dir).catch(() => undefined);
  if (!files) return;
  const disks = await diskRealPaths(dir, files);
  if (disks.some((disk) => backed.has(disk))) return;
  const locks = lockFileNames(files);
  const held: ReleaseLock[] = [];
  try {
    if (!(await tryLockEach(dir, locks, held))) return;
    // A boot may have put an overlay over it before the locks were held.
    const backedNow = await scanBacked();
    if (!backedNow || disks.some((disk) => backedNow.has(disk))) return;
    await removeAllBut(dir, locks);
    log?.(`Removed cached VM image ${path.basename(dir)}`);
  } finally {
    for (const release of held) await release();
  }
  await fs.rmdir(dir).catch(() => undefined);
}

/** The real paths of the disk images in an image dir. */
function diskRealPaths(dir: string, files: string[]): Promise<string[]> {
  const disks = files.filter((file) => DISK_IMAGE_PATTERN.test(file));
  return Promise.all(disks.map((file) => realPath(path.join(dir, file))));
}

/** Every lock in an image dir: each disk's, and any left by a download whose disk is not there yet. */
function lockFileNames(files: string[]): Set<string> {
  return new Set([
    ...files.filter((file) => DISK_IMAGE_PATTERN.test(file)).map((file) => `${file}.lock`),
    ...files.filter((file) => file.endsWith('.lock')),
  ]);
}

/** Take each lock in turn into `held`; false at the first one someone else holds. */
async function tryLockEach(dir: string, locks: Set<string>, held: ReleaseLock[]): Promise<boolean> {
  for (const lock of locks) {
    const release = await tryLockFile(path.join(dir, lock));
    if (!release) return false;
    held.push(release);
  }
  return true;
}

async function removeAllBut(dir: string, keep: Set<string>): Promise<void> {
  for (const file of await fs.readdir(dir)) {
    if (keep.has(file)) continue;
    await fs.rm(path.join(dir, file), { recursive: true, force: true });
  }
}

/** {@link readBackingFiles}, or undefined (logged) when an overlay cannot be read. */
async function scanBackingFiles(
  workRoot: string,
  run: RunForOutput,
  qemuImg: string,
  log: SweepVmImageCacheOptions['log'],
): Promise<Set<string> | undefined> {
  try {
    return await readBackingFiles(workRoot, run, qemuImg);
  } catch (error) {
    log?.(
      `VM image cache sweep skipped: cannot read a VM overlay (${describeError(error).message})`,
    );
    return undefined;
  }
}

/**
 * The base images the VMs on this host still back: the backing file of every
 * `<workRoot>/nosana-vm-*\/overlay.qcow2`, real paths. Throws when an overlay
 * cannot be read, since what it backs is then unknown.
 */
async function readBackingFiles(
  workRoot: string,
  run: RunForOutput,
  qemuImg: string,
): Promise<Set<string>> {
  const backed = new Set<string>();
  const names = await fs.readdir(workRoot).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(WORK_DIR_PREFIX)) continue;
    const overlay = path.join(workRoot, name, OVERLAY_FILE);
    if (!(await pathExists(overlay))) continue;
    const backing = await readBackingFile(run, qemuImg, overlay);
    if (backing) backed.add(backing);
  }
  return backed;
}

/** An overlay's backing file, as a real path. `--force-share` reads one a running QEMU holds open. */
async function readBackingFile(
  run: RunForOutput,
  qemuImg: string,
  overlay: string,
): Promise<string | undefined> {
  const output = await run(qemuImg, ['info', '--force-share', '--output=json', overlay]);
  const info = JSON.parse(output) as QemuImgInfo;
  const backing = info['full-backing-filename'] ?? info['backing-filename'];
  if (!backing) return undefined;
  return realPath(path.resolve(path.dirname(overlay), backing));
}

async function realPath(target: string): Promise<string> {
  return fs.realpath(target).catch(() => target);
}
