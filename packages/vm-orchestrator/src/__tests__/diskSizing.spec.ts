import { describe, expect, it } from 'vitest';

import { resolveAutoDiskMiB, type FsCapacity } from '../diskSizing.js';

const capacity = (freeMiB: number, totalMiB: number) => async (): Promise<FsCapacity> => ({
  freeMiB,
  totalMiB,
});

describe('resolveAutoDiskMiB', () => {
  it('grows an unsized disk to free space minus the default reserve', async () => {
    // total 1,000,000 MiB: the 10% reserve (100,000) beats the 10 GiB floor.
    expect(await resolveAutoDiskMiB(capacity(500_000, 1_000_000), '/work', {})).toBe(400_000);
  });

  it('keeps at least 10 GiB free on a small filesystem', async () => {
    expect(await resolveAutoDiskMiB(capacity(50_000, 60_000), '/work', {})).toBe(39_760);
  });

  it('honours an explicit disk reserve (VM_HOST_RESERVE_DISK)', async () => {
    const budget = { diskReserveMiB: 2048 };
    expect(await resolveAutoDiskMiB(capacity(50_000, 100_000), '/work', budget)).toBe(47_952);
  });

  it('leaves the disk at base size when nothing is free to claim', async () => {
    expect(await resolveAutoDiskMiB(capacity(5_000, 1_000_000), '/work', {})).toBeUndefined();
  });

  it('sizes an unsized disk to the node budget, not the whole filesystem', async () => {
    const budget = { diskCapacityMiB: 100_000 };
    expect(await resolveAutoDiskMiB(capacity(500_000, 1_000_000), '/work', budget)).toBe(100_000);
  });

  it('bounds the node disk budget by the space actually free', async () => {
    const budget = { diskCapacityMiB: 500_000 };
    expect(await resolveAutoDiskMiB(capacity(50_000, 1_000_000), '/work', budget)).toBe(50_000);
  });

  it('leaves the disk at base size when the filesystem cannot be probed', async () => {
    const failing = async (): Promise<FsCapacity> => {
      throw new Error('ENOENT');
    };
    expect(await resolveAutoDiskMiB(failing, '/work', {})).toBeUndefined();
  });
});
