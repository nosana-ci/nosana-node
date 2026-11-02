import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** Where Linux lists its mounts. */
const MOUNTS_PATH = '/proc/mounts';
/** The VMs' work root under the node's data directory: work dirs and the image cache. */
const WORK_ROOT_DIR_NAME = 'vms';

/** One line of the mount table. */
interface Mount {
  /** Where it is mounted, unescaped. */
  mountPoint: string;
  /** Its filesystem type (`ext4`, `tmpfs`). */
  fsType: string;
}

/** Where the VMs' work root is under the node's data directory (`--config`): `<dataDir>/vms`. */
export function vmWorkRootPath(dataDir: string): string {
  return path.join(dataDir, WORK_ROOT_DIR_NAME);
}

/**
 * The VMs' work root (see vmWorkRootPath), made when missing; refused on a tmpfs (see
 * assertNotTmpfs).
 */
export function makeVmWorkRoot(
  dataDir: string,
  mountsPath = MOUNTS_PATH,
  platform: NodeJS.Platform = process.platform,
): string {
  const workRoot = vmWorkRootPath(dataDir);
  assertNotTmpfs(workRoot, mountsPath, platform);
  mkdirSync(workRoot, { recursive: true });
  return workRoot;
}

/**
 * Refuses a VM work root on a tmpfs: overlays grow with the guests' writes, so on a tmpfs they
 * would eat the host's RAM. Judges the mount holding `dir` (the longest mount point that
 * contains it) from the mount table. Linux only; elsewhere, or with no readable mount table,
 * it checks nothing.
 */
export function assertNotTmpfs(
  dir: string,
  mountsPath = MOUNTS_PATH,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'linux') return;
  const mounts = readMountTable(mountsPath);
  if (!mounts) return;
  const mount = findMountHolding(mounts, resolveRealPath(dir));
  if (mount?.fsType !== 'tmpfs') return;
  throw new Error(
    `VM work root ${dir} is on a tmpfs (${mount.mountPoint}); ` +
      "put the node's data directory (--config) on disk",
  );
}

/** The mounts in the table at `mountsPath`, in its order; undefined when it cannot be read. */
function readMountTable(mountsPath: string): Mount[] | undefined {
  let table: string;
  try {
    table = readFileSync(mountsPath, 'utf8');
  } catch {
    return undefined;
  }
  return table.split('\n').flatMap((line) => {
    const [, mountPoint, fsType] = line.split(' ');
    if (!mountPoint || !fsType) return [];
    return [{ mountPoint: unescapeMountPoint(mountPoint), fsType }];
  });
}

/** The mount table octal-escapes spaces and the like (`\040`). */
function unescapeMountPoint(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

/** `dir` resolved, through symlinks once it exists. */
function resolveRealPath(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return realpathSync(resolved);
  } catch {
    // Not created yet: judged as given.
    return resolved;
  }
}

/** The mount `target` is on: the longest mount point that contains it. */
function findMountHolding(mounts: Mount[], target: string): Mount | undefined {
  let holding: Mount | undefined;
  for (const mount of mounts) {
    if (!isWithin(target, mount.mountPoint)) continue;
    // A later line for the same mount point over-mounts the earlier one.
    if (!holding || mount.mountPoint.length >= holding.mountPoint.length) holding = mount;
  }
  return holding;
}

function isWithin(target: string, mountPoint: string): boolean {
  return mountPoint === '/' || target === mountPoint || target.startsWith(`${mountPoint}/`);
}
