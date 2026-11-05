import { describe, expect, it } from 'vitest';

import { resolveAutoDiskMiB, type FsCapacity } from '../diskSizing.js';

const capacity = (freeMiB: number, totalMiB: number) => async (): Promise<FsCapacity> => ({
  freeMiB,
  totalMiB,
});

describe('resolveAutoDiskMiB', () => {
  it('grows an unsized disk to free space minus the reserve', async () => {
    // total 1,000,000 MiB: the 10% reserve (100,000) beats the 10 GiB floor.
    expect(await resolveAutoDiskMiB(capacity(500_000, 1_000_000), '/work', undefined)).toBe(
      400_000,
    );
  });

  it('keeps at least 10 GiB free on a small filesystem', async () => {
    expect(await resolveAutoDiskMiB(capacity(50_000, 60_000), '/work', undefined)).toBe(39_760);
  });

  it('leaves the disk at base size when nothing is free to claim', async () => {
    expect(
      await resolveAutoDiskMiB(capacity(5_000, 1_000_000), '/work', undefined),
    ).toBeUndefined();
  });

  it('sizes the disk to diskMiB, not the whole filesystem', async () => {
    expect(await resolveAutoDiskMiB(capacity(500_000, 1_000_000), '/work', 100_000)).toBe(100_000);
  });

  it('bounds diskMiB by the space actually free', async () => {
    expect(await resolveAutoDiskMiB(capacity(50_000, 1_000_000), '/work', 500_000)).toBe(50_000);
  });

  it('leaves the disk at base size when the filesystem cannot be probed', async () => {
    const failing = async (): Promise<FsCapacity> => {
      throw new Error('ENOENT');
    };
    expect(await resolveAutoDiskMiB(failing, '/work', undefined)).toBeUndefined();
  });
});
