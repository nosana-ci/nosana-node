import fs from 'fs/promises';

const MIB_BYTES = 1024 * 1024;
/** Disk kept free on the work root when auto-sizing: at least this, or 10% of the fs. */
const DEFAULT_DISK_RESERVE_MIB = 10 * 1024;
const DISK_RESERVE_FRACTION = 0.1;

/** Filesystem capacity (MiB) of the volume holding a directory. */
export interface FsCapacity {
  freeMiB: number;
  totalMiB: number;
}

/** Probe a directory's filesystem capacity. Injectable for tests. */
export type FreeSpaceLike = (dir: string) => Promise<FsCapacity>;

/** The operator's disk limits for a VM. */
export interface DiskBudget {
  /**
   * The node's disk budget (MiB), from `--disk` / `VM_NODE_DISK`. When set it is
   * the disk size, capped by the space actually free: the qcow2 virtual size is
   * a limit the guest cannot write past, so several nodes can split one disk.
   */
  diskCapacityMiB?: number;
  /**
   * MiB to keep free on the filesystem when growing to fill it, from
   * `VM_HOST_RESERVE_DISK`. Default: max(10 GiB, 10% of the filesystem).
   * Ignored when `diskCapacityMiB` is set.
   */
  diskReserveMiB?: number;
}

/** Free and total space via fs.statfs, in MiB (bavail: space usable without root). */
export async function statfsCapacity(dir: string): Promise<FsCapacity> {
  const stats = await fs.statfs(dir);
  return {
    freeMiB: Math.floor((stats.bavail * stats.bsize) / MIB_BYTES),
    totalMiB: Math.floor((stats.blocks * stats.bsize) / MIB_BYTES),
  };
}

/**
 * The size (MiB) to grow a VM's disk to: the node's budget bounded by the space
 * free, or without one the free space minus a host reserve. The qcow2 overlay
 * is thin, so this is a write ceiling, not an upfront allocation; probing at
 * boot means a second VM sees the disk the first one already left. Undefined
 * leaves the overlay at the base image's size (probe failed, nothing free).
 */
export async function resolveAutoDiskMiB(
  freeSpace: FreeSpaceLike,
  dir: string,
  budget: DiskBudget,
): Promise<number | undefined> {
  const { diskCapacityMiB, diskReserveMiB } = budget;
  const capacity = await probeCapacity(freeSpace, dir);
  if (!capacity) return undefined;
  const target =
    diskCapacityMiB === undefined
      ? capacity.freeMiB - (diskReserveMiB ?? defaultReserveMiB(capacity))
      : Math.min(diskCapacityMiB, capacity.freeMiB);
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

function defaultReserveMiB(capacity: FsCapacity): number {
  return Math.max(DEFAULT_DISK_RESERVE_MIB, Math.floor(capacity.totalMiB * DISK_RESERVE_FRACTION));
}
