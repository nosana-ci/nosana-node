import fs from 'fs/promises';

const MIB_BYTES = 1024 * 1024;
/** Disk kept free on the work root when auto-sizing: at least this, or 10% of the fs. */
const MIN_DISK_RESERVE_MIB = 10 * 1024;
const DISK_RESERVE_FRACTION = 0.1;

/** Filesystem capacity (MiB) of the volume holding a directory. */
export interface FsCapacity {
  freeMiB: number;
  totalMiB: number;
}

/** Probe a directory's filesystem capacity. Injectable for tests. */
export type FreeSpaceLike = (dir: string) => Promise<FsCapacity>;

/** Free and total space via fs.statfs, in MiB (bavail: space usable without root). */
export async function statfsCapacity(dir: string): Promise<FsCapacity> {
  const stats = await fs.statfs(dir);
  return {
    freeMiB: Math.floor((stats.bavail * stats.bsize) / MIB_BYTES),
    totalMiB: Math.floor((stats.blocks * stats.bsize) / MIB_BYTES),
  };
}

/**
 * The size (MiB) to grow a VM's disk to: `diskMiB` bounded by the space free (the qcow2
 * virtual size is a limit the guest cannot write past, so several nodes can split one disk),
 * or without it the free space minus max(10 GiB, 10% of the filesystem). The overlay is thin,
 * so this is a write ceiling, not an upfront allocation; probing at boot means a second VM
 * sees the disk the first one already left. Undefined leaves the overlay at the base image's
 * size (probe failed, nothing free).
 */
export async function resolveAutoDiskMiB(
  freeSpace: FreeSpaceLike,
  dir: string,
  diskMiB: number | undefined,
): Promise<number | undefined> {
  const capacity = await probeCapacity(freeSpace, dir);
  if (!capacity) return undefined;
  const target =
    diskMiB === undefined
      ? capacity.freeMiB - reserveMiB(capacity)
      : Math.min(diskMiB, capacity.freeMiB);
  return target > 0 ? target : undefined;
}

async function probeCapacity(
  freeSpace: FreeSpaceLike,
  dir: string,
): Promise<FsCapacity | undefined> {
  try {
    return await freeSpace(dir);
  } catch {
    return undefined;
  }
}

function reserveMiB(capacity: FsCapacity): number {
  return Math.max(MIN_DISK_RESERVE_MIB, Math.floor(capacity.totalMiB * DISK_RESERVE_FRACTION));
}
