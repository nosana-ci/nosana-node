import { describe, it, expect } from 'vitest';

import {
  attributeGpuStats,
  isDescendantOf,
  parseGpuSample,
} from '../gpuStats.js';

const GPU0 = 'GPU-aaaaaaaa-0000-0000-0000-000000000000';
const GPU1 = 'GPU-bbbbbbbb-0000-0000-0000-000000000000';

/**
 * Two GPUs. Container A (init pid 1000) has a worker (1200) on GPU0 and a
 * direct child (1100) on GPU1. Container B (init pid 2000) has one process
 * (2100) on GPU0. Pid 3000 is a host process on GPU1 that belongs to nobody.
 */
const SAMPLE = [
  `0, ${GPU0}, 75, 12000, 24576`,
  `1, ${GPU1}, 30, 2048, 24576`,
  '---',
  `1200, ${GPU0}, 8192`,
  `2100, ${GPU0}, 3800`,
  `1100, ${GPU1}, 1024`,
  `3000, ${GPU1}, 1024`,
  '---',
  '# gpu         pid   type     sm    mem    enc    dec    command',
  '# Idx           #    C/G      %      %      %      %    name',
  '    0        1200     C     60     40      -      -    python',
  '    0        2100     C     15      5      -      -    python',
  '    1        1100     C      -      -      -      -    python',
  '    1        3000     C     30     10      -      -    python',
  '---',
  '   1     0',
  '1000     1',
  '1100  1000',
  '1150  1100',
  '1200  1150',
  '2000     1',
  '2100  2000',
  '3000     1',
  '',
].join('\n');

describe('parseGpuSample', () => {
  it('reads devices, processes with pmon figures and the process tree', () => {
    const snapshot = parseGpuSample(SAMPLE)!;

    expect(snapshot.devices.get(GPU0)).toEqual({
      index: 0,
      utilization: 75,
      memoryUsedMiB: 12000,
      memoryTotalMiB: 24576,
    });
    expect(snapshot.processes).toEqual([
      { pid: 1200, gpuUuid: GPU0, memoryUsedMiB: 8192, smPercent: 60 },
      { pid: 2100, gpuUuid: GPU0, memoryUsedMiB: 3800, smPercent: 15 },
      { pid: 1100, gpuUuid: GPU1, memoryUsedMiB: 1024, smPercent: undefined },
      { pid: 3000, gpuUuid: GPU1, memoryUsedMiB: 1024, smPercent: 30 },
    ]);
    expect(snapshot.parents.get(1200)).toBe(1150);
    expect(snapshot.parents.get(1)).toBe(0);
  });

  it('tolerates an idle node with no GPU processes and no pmon output', () => {
    const snapshot = parseGpuSample(
      [`0, ${GPU0}, 0, 0, 24576`, '---', '---', '---', '1 0', '500 1'].join(
        '\n'
      )
    )!;
    expect(snapshot.devices.size).toBe(1);
    expect(snapshot.processes).toEqual([]);
    expect(snapshot.parents.size).toBe(2);
  });

  it('rejects output that is not the four expected sections', () => {
    expect(parseGpuSample('')).toBeUndefined();
    expect(parseGpuSample('NVIDIA-SMI has failed')).toBeUndefined();
  });

  it('treats [N/A] figures as zero', () => {
    const snapshot = parseGpuSample(
      [`0, ${GPU0}, [N/A], [N/A], 24576`, '---', '---', '---', '1 0'].join('\n')
    )!;
    expect(snapshot.devices.get(GPU0)?.utilization).toBe(0);
    expect(snapshot.devices.get(GPU0)?.memoryUsedMiB).toBe(0);
  });
});

describe('isDescendantOf', () => {
  const parents = new Map([
    [1, 0],
    [10, 1],
    [11, 10],
    [12, 11],
    [20, 1],
  ]);

  it('matches the root itself and anything below it', () => {
    expect(isDescendantOf(parents, 10, 10)).toBe(true);
    expect(isDescendantOf(parents, 12, 10)).toBe(true);
  });

  it('stops at init without matching', () => {
    expect(isDescendantOf(parents, 20, 10)).toBe(false);
    expect(isDescendantOf(parents, 1, 10)).toBe(false);
  });

  it('gives up on a pid missing from the tree', () => {
    expect(isDescendantOf(parents, 999, 10)).toBe(false);
  });

  it('terminates on a cyclic tree', () => {
    const cyclic = new Map([
      [5, 6],
      [6, 5],
    ]);
    expect(isDescendantOf(cyclic, 5, 10)).toBe(false);
  });
});

describe('attributeGpuStats', () => {
  const snapshot = parseGpuSample(SAMPLE)!;

  it('gives a container the processes under its init pid, per device', () => {
    const stat = attributeGpuStats(snapshot, 1000);

    expect(stat.devices).toEqual([
      // pmon reported 60% for the container's only process here.
      {
        index: 0,
        gpu_percent: 60,
        memory_usage: 8192,
        memory_limit: 24,
        memory_percent: 33.33,
      },
      // pmon had no figure on this device, so the device's own 30% stands in.
      {
        index: 1,
        gpu_percent: 30,
        memory_usage: 1024,
        memory_limit: 24,
        memory_percent: 4.17,
      },
    ]);
    expect(stat.gpu_percent).toBe(90);
    expect(stat.memory_usage).toBe(9216);
    expect(stat.memory_limit).toBe(48);
    expect(stat.memory_percent).toBe(18.75);
  });

  it('keeps another container and host processes out of the reading', () => {
    const stat = attributeGpuStats(snapshot, 2000);

    expect(stat.devices).toEqual([
      {
        index: 0,
        gpu_percent: 15,
        memory_usage: 3800,
        memory_limit: 24,
        memory_percent: 15.46,
      },
    ]);
  });

  it('reports zeros with no devices for a container off the GPU', () => {
    expect(attributeGpuStats(snapshot, 4000)).toEqual({
      gpu_percent: 0,
      memory_usage: 0,
      memory_limit: 0,
      memory_percent: 0,
      devices: [],
    });
  });

  it('caps a device at 100% when several processes report utilisation', () => {
    const busy = parseGpuSample(
      [
        `0, ${GPU0}, 100, 20000, 24576`,
        '---',
        `1100, ${GPU0}, 10000`,
        `1200, ${GPU0}, 10000`,
        '---',
        '    0        1100     C     70     40     -     -    python',
        '    0        1200     C     70     40     -     -    python',
        '---',
        '1 0',
        '1000 1',
        '1100 1000',
        '1200 1000',
      ].join('\n')
    )!;
    const stat = attributeGpuStats(busy, 1000);
    expect(stat.devices[0].gpu_percent).toBe(100);
    expect(stat.memory_usage).toBe(20000);
  });
});
