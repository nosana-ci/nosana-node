import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';

import { isPidAlive } from './CidRegistry.js';
import { sleep } from './util.js';

const execFileAsync = promisify(execFile);

/** Disk-image file extensions a VM image is expected to carry. */
const DISK_EXT = /\.(qcow2|img|raw)$/i;

export interface VmImageResolverOptions {
  /** Where pulled/downloaded images are cached (default: <tmp>/nosana-vm-images). */
  cacheDir?: string;
  /** The oras binary, for OCI-artifact refs (default: 'oras'). */
  orasBinary?: string;
  /** Process runner (oras) — injectable so the resolver is testable without oras. */
  run?: (command: string, args: string[]) => Promise<void>;
  /** URL downloader — injectable so the resolver is testable without the network. */
  download?: (url: string, dest: string) => Promise<void>;
  /**
   * Fetch the published sha256 hex for an https image (the sibling `<url>.sha256`
   * publish.sh writes), or undefined when none is published. Injectable so the
   * resolver is testable without the network.
   */
  fetchChecksum?: (url: string) => Promise<string | undefined>;
}

/** How often a waiting process re-checks another's image download lock. */
const LOCK_POLL_MS = 1000;
/** A lock file with no readable owner yet is only abandoned after this long. */
const LOCK_UNOWNED_GRACE_MS = 10_000;

/**
 * Try once to take the lock for one cached image: a lock file created
 * exclusively, holding our PID. A lock whose owner has died (a crashed
 * download) is taken over. Resolves to the function that releases it, or
 * undefined while someone else holds it.
 */
async function tryLockImage(
  lockPath: string,
): Promise<(() => Promise<void>) | undefined> {
  for (;;) {
    try {
      await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' });
      return () => fs.rm(lockPath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const owner = Number((await fs.readFile(lockPath, 'utf8').catch(() => '')).trim());
    const abandoned = owner
      ? !isPidAlive(owner)
      : Date.now() - ((await fs.stat(lockPath).catch(() => null))?.mtimeMs ?? 0) >
        LOCK_UNOWNED_GRACE_MS;
    if (!abandoned) return undefined;
    await fs.rm(lockPath, { force: true });
  }
}

/**
 * Take the lock for one cached image (`<file>.lock`), waiting while another
 * process holds it. The resolver holds it while downloading, the hypervisor
 * while creating an overlay over the image, and {@link sweepVmImageCache}
 * while deleting it. Resolves to the function that releases it.
 */
export async function lockVmImage(
  imagePath: string,
): Promise<() => Promise<void>> {
  for (;;) {
    const release = await tryLockImage(`${imagePath}.lock`);
    if (release) return release;
    await sleep(LOCK_POLL_MS);
  }
}

function isLocalPath(image: string): boolean {
  return (
    image.startsWith('/') || image.startsWith('./') || image.startsWith('../')
  );
}

function sanitizeRef(ref: string): string {
  return ref.replace(/[^a-zA-Z0-9._-]/g, '_');
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

async function fetchToFile(url: string, dest: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`failed to download '${url}': HTTP ${res.status}`);
  }
  await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest));
}

/**
 * Fetch the sha256 hex published alongside an image as `<url>.sha256`. Returns
 * undefined when none is published (404 / network error) so unverified upstream
 * URLs still resolve. Accepts both a bare digest and `sha256sum` output
 * (`<hex>  <name>`).
 */
async function fetchSha256(url: string): Promise<string | undefined> {
  let res: Response;
  try {
    res = await fetch(`${url}.sha256`);
  } catch {
    return undefined;
  }
  if (!res.ok) return undefined;
  const digest = (await res.text()).trim().split(/\s+/)[0]?.toLowerCase();
  return digest && /^[0-9a-f]{64}$/.test(digest) ? digest : undefined;
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Resolve a VM `image` reference to a local disk-image path. Supports:
 * - a local filesystem path (passed straight through, for dev),
 * - an `http(s)://` URL to a disk image (e.g. a public cloud image), downloaded
 *   and cached — this is how real cloud images are distributed,
 * - an OCI artifact ref (`registry/repo:tag`), pulled with `oras` and cached —
 *   for VM images we publish ourselves alongside container images.
 *
 * Every side effect is injectable (`run` for the oras subprocess, `download`,
 * `fetchChecksum`, `cacheDir`), so hosts override only where they want
 * specific config — the defaults shell out to `oras` on PATH and cache under
 * the OS tmpdir.
 */
export function createVmImageResolver(
  opts: VmImageResolverOptions = {},
): (image: string) => Promise<string> {
  const cacheDir = opts.cacheDir ?? path.join(os.tmpdir(), 'nosana-vm-images');
  const orasBinary = opts.orasBinary ?? 'oras';
  const run =
    opts.run ??
    (async (command, args) => {
      await execFileAsync(command, args);
    });
  const download = opts.download ?? fetchToFile;
  const fetchChecksum = opts.fetchChecksum ?? fetchSha256;

  async function findDiskFile(dir: string): Promise<string | undefined> {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      return undefined;
    }
    const disk = entries.find((entry) => DISK_EXT.test(entry));
    return disk ? path.join(dir, disk) : undefined;
  }

  /**
   * The sha256 hex recorded for a cached image (a sibling `<file>.sha256` written
   * at download time). Falls back to hashing the file when no sidecar exists —
   * e.g. a node warmed by an older resolver that recorded none — so it still
   * detects a same-URL re-publish on its next resolve.
   */
  async function cachedDigest(
    digestPath: string,
    filePath: string,
  ): Promise<string> {
    try {
      const recorded = (await fs.readFile(digestPath, 'utf8')).trim();
      if (/^[0-9a-f]{64}$/.test(recorded)) return recorded;
    } catch {
      // no sidecar — fall through and hash the cached file.
    }
    return sha256File(filePath);
  }

  return async (image: string): Promise<string> => {
    if (isLocalPath(image)) return image;

    const dest = path.join(cacheDir, sanitizeRef(image));

    // http(s) URL — download the disk image directly.
    if (/^https?:\/\//i.test(image)) {
      const fileName = path.basename(new URL(image).pathname) || 'disk.img';
      const filePath = path.join(dest, fileName);
      const digestPath = `${filePath}.sha256`;

      // The published checksum is the source of truth for freshness: fetch it
      // up front so a cache hit is validated against the cached bytes, not just
      // the file's presence. This is what lets a same-URL re-publish (new bytes
      // under the same key) be detected and refetched instead of serving stale.
      const expected = await fetchChecksum(image);

      const cacheHit = async (): Promise<boolean> => {
        if (!(await pathExists(filePath))) return false;
        // With no published checksum we can't tell a stale cache from a fresh
        // one, so keep the by-URL cache-hit behaviour for arbitrary images.
        if (!expected) return true;
        // A differing sha256 means the image was re-published: refetch.
        return (await cachedDigest(digestPath, filePath)) === expected;
      };
      if (await cacheHit()) return filePath;

      await fs.mkdir(dest, { recursive: true });
      // Node processes on a host share this cache. One downloads while the
      // others wait, then they take its verified copy instead of racing it
      // for the same temp file (which failed every job but one on a new image).
      const release = await lockVmImage(filePath);
      try {
        if (await cacheHit()) return filePath;

        // Download to a temp path of our own, then publish into the cache only
        // once it's complete and (if a sibling `<url>.sha256` is published)
        // verified — so a partial or tampered file is never served as a cache
        // hit, and a broken lock costs a duplicate download, never a clobber.
        const tmpPath = `${filePath}.part.${process.pid}`;
        try {
          await download(image, tmpPath);
          if (expected) {
            const actual = await sha256File(tmpPath);
            if (actual !== expected) {
              throw new Error(
                `checksum mismatch for '${image}': expected ${expected}, got ${actual}`,
              );
            }
          }
          await fs.rename(tmpPath, filePath);
        } finally {
          await fs.rm(tmpPath, { force: true }).catch(() => undefined);
        }
        // Record the verified digest next to the image so the next resolve can
        // detect a re-publish without re-hashing the (multi-GB) file.
        if (expected) await fs.writeFile(digestPath, expected).catch(() => undefined);
        return filePath;
      } finally {
        await release();
      }
    }

    // OCI artifact ref — pull with oras.
    const cached = await findDiskFile(dest);
    if (cached) return cached; // cache hit

    await fs.mkdir(dest, { recursive: true });
    await run(orasBinary, ['pull', image, '--output', dest]);

    const file = await findDiskFile(dest);
    if (!file) {
      throw new Error(
        `OCI artifact '${image}' contained no disk image (expected a .qcow2/.img/.raw file — the publisher must push it with a filename title)`,
      );
    }
    return file;
  };
}

/** Run a process to completion, resolving with its stdout (qemu-img). */
export type RunForOutput = (command: string, args: string[]) => Promise<string>;

export interface SweepVmImageCacheOptions {
  /** Runs `qemu-img info` (default: execFile); injectable for tests. */
  run?: RunForOutput;
  qemuImgBinary?: string;
  log?: (message: string) => void;
}

/**
 * The base images the VMs on this host still back: the backing file of every
 * `<workRoot>/nosana-vm-*\/overlay.qcow2`, real paths. `--force-share` reads
 * an overlay a running QEMU holds open. Throws when an overlay cannot be read,
 * since what it backs is then unknown.
 */
async function backingFiles(
  workRoot: string,
  run: RunForOutput,
  qemuImg: string,
): Promise<Set<string>> {
  const backed = new Set<string>();
  let entries: string[];
  try {
    entries = await fs.readdir(workRoot);
  } catch {
    return backed;
  }
  for (const name of entries) {
    if (!name.startsWith('nosana-vm-')) continue;
    const overlay = path.join(workRoot, name, 'overlay.qcow2');
    if (!(await pathExists(overlay))) continue;
    const info = JSON.parse(
      await run(qemuImg, ['info', '--force-share', '--output=json', overlay]),
    ) as { 'backing-filename'?: string; 'full-backing-filename'?: string };
    const backing = info['full-backing-filename'] ?? info['backing-filename'];
    if (backing) {
      backed.add(await realPath(path.resolve(path.dirname(overlay), backing)));
    }
  }
  return backed;
}

async function realPath(target: string): Promise<string> {
  return fs.realpath(target).catch(() => target);
}

/**
 * Delete every cached image the host no longer needs: each image dir under
 * `cacheDir` whose image is not in `keep` (image references, as resolved) and
 * whose disk file backs no VM overlay under `workRoot`. Each dir's lock is
 * taken first (one held by a live process, a download or a boot, spares the
 * dir), the backing files are read again under it, and the dir is emptied;
 * the lock is released last. An overlay that cannot be read stops the sweep:
 * deleting nothing is the safe answer.
 */
export async function sweepVmImageCache(
  cacheDir: string,
  keep: string[],
  workRoot: string,
  opts: SweepVmImageCacheOptions = {},
): Promise<void> {
  const run =
    opts.run ??
    (async (command, args) => (await execFileAsync(command, args)).stdout);
  const qemuImg = opts.qemuImgBinary ?? 'qemu-img';
  const scan = async (): Promise<Set<string> | undefined> => {
    try {
      return await backingFiles(workRoot, run, qemuImg);
    } catch (error) {
      opts.log?.(
        `VM image cache sweep skipped: cannot read a VM overlay (${(error as Error).message})`,
      );
      return undefined;
    }
  };

  const keepDirs = new Set(keep.map(sanitizeRef));
  let entries: string[];
  try {
    entries = await fs.readdir(cacheDir);
  } catch {
    return;
  }
  const backed = await scan();
  if (!backed) return;

  for (const name of entries) {
    if (keepDirs.has(name)) continue;
    const dir = path.join(cacheDir, name);
    let files: string[];
    try {
      files = await fs.readdir(dir);
    } catch {
      continue;
    }
    const disks = await Promise.all(
      files
        .filter((file) => DISK_EXT.test(file))
        .map((file) => realPath(path.join(dir, file))),
    );
    if (disks.some((disk) => backed.has(disk))) continue;

    // Every lock in the dir: each disk's, and any left by a download whose
    // disk is not there yet.
    const locks = new Set([
      ...files.filter((file) => DISK_EXT.test(file)).map((file) => `${file}.lock`),
      ...files.filter((file) => file.endsWith('.lock')),
    ]);
    const releases: Array<() => Promise<void>> = [];
    try {
      let held = true;
      for (const lock of locks) {
        const release = await tryLockImage(path.join(dir, lock));
        if (!release) {
          held = false;
          break;
        }
        releases.push(release);
      }
      if (!held) continue;

      // A boot may have put an overlay over it before we held the lock.
      const backedNow = await scan();
      if (!backedNow || disks.some((disk) => backedNow.has(disk))) continue;

      for (const file of await fs.readdir(dir)) {
        if (locks.has(file)) continue;
        await fs.rm(path.join(dir, file), { recursive: true, force: true });
      }
      opts.log?.(`Removed cached VM image ${name}`);
    } finally {
      for (const release of releases) await release();
    }
    await fs.rmdir(dir).catch(() => undefined);
  }
}
