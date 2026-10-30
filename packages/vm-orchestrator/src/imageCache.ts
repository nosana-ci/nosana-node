import fs from 'fs/promises';
import path from 'path';

import { isPidAlive } from './processes.js';
import { describeError, sleep } from './util.js';

/** The image cache's directory name (the node puts it under its work root). */
export const VM_IMAGE_CACHE_DIR = 'nosana-vm-images';
/** Disk-image file extensions a cached VM image carries. */
export const DISK_IMAGE_PATTERN = /\.(qcow2|img|raw)$/i;

/** How often a waiting process re-checks another's image lock. */
const LOCK_POLL_MS = 1000;
/** A lock file with no readable owner yet is only abandoned after this long. */
const LOCK_UNOWNED_GRACE_MS = 10_000;

/** Frees an image lock. */
export type ReleaseLock = () => Promise<void>;

/** The cache dir name of an image reference: the reference, made a safe file name. */
export function cacheDirName(ref: string): string {
  return ref.replace(/[^a-zA-Z0-9._-]/g, '_');
}

/** Where an image downloaded from `url` is cached. */
export function cachedImagePath(cacheDir: string, url: string): string {
  const fileName = path.basename(new URL(url).pathname) || 'disk.img';
  return path.join(cacheDir, cacheDirName(url), fileName);
}

/** The lock file of a cached image. */
export function imageLockPath(imagePath: string): string {
  return `${imagePath}.lock`;
}

/**
 * Take the lock for one cached image (`<file>.lock`), waiting while another
 * process holds it. The resolver holds it while downloading, the hypervisor
 * while creating an overlay over the image, and the cache sweep while deleting
 * it. Resolves to the function that releases it.
 */
export async function lockVmImage(imagePath: string): Promise<ReleaseLock> {
  for (;;) {
    const release = await tryLockFile(imageLockPath(imagePath));
    if (release) return release;
    await sleep(LOCK_POLL_MS);
  }
}

/**
 * Try once to take a lock file: created exclusively, holding our pid. A lock
 * whose owner has died (a crashed download) is taken over. Resolves to the
 * function that releases it, or undefined while someone else holds it.
 */
export async function tryLockFile(lockPath: string): Promise<ReleaseLock | undefined> {
  for (;;) {
    if (await createLockFile(lockPath)) return () => fs.rm(lockPath, { force: true });
    if (!(await isLockAbandoned(lockPath))) return undefined;
    await fs.rm(lockPath, { force: true });
  }
}

/** Create the lock file holding our pid; false when it exists already. */
async function createLockFile(lockPath: string): Promise<boolean> {
  try {
    await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' });
    return true;
  } catch (error) {
    if (describeError(error).code === 'EEXIST') return false;
    throw error;
  }
}

/** Is the lock's owner dead, or has it held an unreadable lock past the grace period? */
async function isLockAbandoned(lockPath: string): Promise<boolean> {
  const owner = Number((await fs.readFile(lockPath, 'utf8').catch(() => '')).trim());
  if (owner) return !isPidAlive(owner);
  const changedMs = (await fs.stat(lockPath).catch(() => null))?.mtimeMs ?? 0;
  return Date.now() - changedMs > LOCK_UNOWNED_GRACE_MS;
}
