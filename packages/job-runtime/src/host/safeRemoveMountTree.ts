import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MOUNTINFO_PATH = '/proc/self/mountinfo';
const UNMOUNT_TIMEOUT_MS = 10_000;

export type SafeRemoveMountTreeOptions = {
  /**
   * When true, attempts lazy unmount (`fusermount3 -uz` / `fusermount -uz` / `umount -l`)
   * on detected mountpoints under `targetDir` before re-checking mountinfo.
   * Only set true after confirming the owning sidecar container is stopped.
   */
  allowLazyUnmount?: boolean;
  readMountInfo?: () => Promise<string | undefined>;
  unmountPath?: (mountPoint: string) => Promise<void>;
};

export type SafeRemoveMountTreeResult = {
  removed: boolean;
  remainingMounts: string[];
};

/**
 * Extracts every mountpoint from Linux `/proc/self/mountinfo` that equals or sits
 * beneath `targetDir`, ordered deepest-first so nested mounts unmount cleanly.
 */
export function findMountsUnder(mountInfo: string, targetDir: string): string[] {
  const normalizedTarget = normalizeDir(targetDir);
  const prefix = normalizedTarget === '/' ? '/' : `${normalizedTarget}/`;
  const matches = new Set<string>();

  for (const line of mountInfo.split('\n')) {
    const mountPoint = parseMountPoint(line);
    if (!mountPoint) continue;
    const normalizedMount = normalizeDir(mountPoint);
    if (normalizedMount === normalizedTarget || normalizedMount.startsWith(prefix)) {
      matches.add(normalizedMount);
    }
  }

  return [...matches].sort((a, b) => b.length - a.length);
}

/** Attempts best-effort lazy unmount of a stale FUSE mountpoint. */
export async function tryLazyUnmount(
  mountPoint: string,
  unmountPath: (mp: string) => Promise<void> = defaultLazyUnmount,
): Promise<void> {
  await unmountPath(mountPoint).catch(() => undefined);
}

/**
 * Removes `targetDir` recursively ONLY when no active mountpoints exist at or
 * beneath it. Prevents `fs.rm` from crossing a live `rshared` FUSE mount and
 * deleting objects in a mounted S3 bucket.
 */
export async function safeRemoveMountTree(
  targetDir: string,
  options: SafeRemoveMountTreeOptions = {},
): Promise<SafeRemoveMountTreeResult> {
  const readMountInfo = options.readMountInfo ?? readProcMountInfo;
  const unmountPath = options.unmountPath ?? defaultLazyUnmount;

  let mounts = await listActiveMountsUnder(targetDir, readMountInfo);
  if (mounts.length > 0 && options.allowLazyUnmount) {
    for (const mountPoint of mounts) {
      await tryLazyUnmount(mountPoint, unmountPath);
    }
    mounts = await listActiveMountsUnder(targetDir, readMountInfo);
  }

  if (mounts.length > 0) {
    return { removed: false, remainingMounts: mounts };
  }

  await fs.rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
  return { removed: true, remainingMounts: [] };
}

async function listActiveMountsUnder(
  targetDir: string,
  readMountInfo: () => Promise<string | undefined>,
): Promise<string[]> {
  const info = await readMountInfo();
  if (!info) return [];
  return findMountsUnder(info, targetDir);
}

async function readProcMountInfo(): Promise<string | undefined> {
  try {
    return await fs.readFile(MOUNTINFO_PATH, 'utf8');
  } catch {
    return undefined;
  }
}

async function defaultLazyUnmount(mountPoint: string): Promise<void> {
  const commands: Array<[string, string[]]> = [
    ['fusermount3', ['-uz', mountPoint]],
    ['fusermount', ['-uz', mountPoint]],
    ['umount', ['-l', mountPoint]],
  ];
  for (const [cmd, args] of commands) {
    try {
      await execFileAsync(cmd, args, { timeout: UNMOUNT_TIMEOUT_MS });
      return;
    } catch {
      // Try next available unmount tool.
    }
  }
}

function parseMountPoint(line: string): string | undefined {
  if (!line.trim()) return undefined;
  const fields = line.split(' ');
  // mountinfo format: id parent major:minor root mount_point options ...
  if (fields.length < 5 || !fields[4]) return undefined;
  return unescapeMountInfoPath(fields[4]);
}

function unescapeMountInfoPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) =>
    String.fromCharCode(parseInt(oct, 8)),
  );
}

function normalizeDir(dir: string): string {
  const resolved = path.resolve(dir);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}
