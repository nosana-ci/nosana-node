import { describe, it, expect } from 'vitest';

import {
  GpuSnapshot,
  attributeGpuStats,
  isDescendantOf,
  parseGpuDevices,
  parseGpuProcesses,
} from '../gpuStats.js';

const GPU0 = 'GPU-aaaaaaaa-0000-0000-0000-000000000000';
const GPU1 = 'GPU-bbbbbbbb-0000-0000-0000-000000000000';

const DEVICES = [`0, ${GPU0}, 75, 12000, 24576`, `1, ${GPU1}, 30, 2048, 24576`, ''].join(
  '\n',
);

/**
 * Two GPUs. Container A (init pid 1000) has a worker (1200) on GPU0 and a
 * direct child (1100) on GPU1. Container B (init pid 2000) has one process
 * (2100) on GPU0. Pid 3000 is a host process on GPU1 that belongs to nobody.
 * The driver reports neither sm nor fb for 1100.
 */
const PMON = [
  '# gpu         pid   type     sm    mem    enc    dec    jpg    ofa     fb   ccpm    command',
  '# Idx           #    C/G      %      %      %      %      %      %     MB     MB    name',
  '    0        1200     C     60     40      -      -      -      -   8192      0    python',
  '    0        2100     C     15      5      -      -      -      -   3800      0    python',
  '    1        1100     C      -      -      -      -      -      -      -      -    python',
  '    1        3000     C     30     10      -      -      -      -   1024      0    python',
  '',
].join('\n');

/** Only the GPU pids' chains, the way the sampler reads them from /proc. */
const PARENTS = new Map([
  [1200, 1150],
  [1150, 1100],
  [1100, 1000],
  [1000, 1],
  [2100, 2000],
  [2000, 1],
  [3000, 1],
]);

const snapshot = (): GpuSnapshot => {
  const devices = parseGpuDevices(DEVICES);
  return {
    devices,
    processes: parseGpuProcesses(PMON, devices),
    parents: PARENTS,
  };
};

describe('parseGpuDevices', () => {
  it('reads one device per line, keyed by uuid', () => {
    const devices = parseGpuDevices(DEVICES);
    expect(devices.size).toBe(2);
    expect(devices.get(GPU0)).toEqual({
      index: 0,
      utilization: 75,
      memoryUsedMiB: 12000,
      memoryTotalMiB: 24576,
    });
    expect(devices.get(GPU1)?.index).toBe(1);
  });

  it('treats [N/A] figures as zero', () => {
    const devices = parseGpuDevices(`0, ${GPU0}, [N/A], [N/A], 24576\n`);
    expect(devices.get(GPU0)?.utilization).toBe(0);
    expect(devices.get(GPU0)?.memoryUsedMiB).toBe(0);
  });

  it('reads no devices from an error or nothing', () => {
    expect(parseGpuDevices('').size).toBe(0);
    expect(parseGpuDevices('NVIDIA-SMI has failed').size).toBe(0);
  });
});

describe('parseGpuProcesses', () => {
  const devices = parseGpuDevices(DEVICES);

  it('locates the columns by the header and maps the gpu index to its uuid', () => {
    expect(parseGpuProcesses(PMON, devices)).toEqual([
      { pid: 1200, gpuUuid: GPU0, memoryUsedMiB: 8192, smPercent: 60 },
      { pid: 2100, gpuUuid: GPU0, memoryUsedMiB: 3800, smPercent: 15 },
      { pid: 1100, gpuUuid: GPU1 },
      { pid: 3000, gpuUuid: GPU1, memoryUsedMiB: 1024, smPercent: 30 },
    ]);
  });

  it('reads an older driver layout without jpg/ofa/ccpm columns', () => {
    const processes = parseGpuProcesses(
      [
        '# gpu        pid  type    sm   mem   enc   dec    fb   command',
        '# Idx          #   C/G     %     %     %     %    MB   name',
        '    0       1200     C    60    40     -     -  8192   python',
      ].join('\n'),
      devices,
    );
    expect(processes).toEqual([
      { pid: 1200, gpuUuid: GPU0, memoryUsedMiB: 8192, smPercent: 60 },
    ]);
  });

  it('skips an idle GPU row, an unknown gpu index and output without a header', () => {
    expect(
      parseGpuProcesses(
        [
          '# gpu         pid   type     sm    mem    enc    dec     fb    command',
          '# Idx           #    C/G      %      %      %      %     MB    name',
          '    0           -     -      -      -      -      -      -    -',
          '    7        1200     C     60     40      -      -   8192    python',
        ].join('\n'),
        devices,
      ),
    ).toEqual([]);
    expect(
      parseGpuProcesses('    0        1200     C     60     40', devices),
    ).toEqual([]);
    expect(parseGpuProcesses('', devices)).toEqual([]);
    expect(parseGpuProcesses('pmon is not supported', devices)).toEqual([]);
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

  it('gives up on a chain cut below the root', () => {
    // 12's parent is known but 11's is not (it exited mid-walk).
    const cut = new Map([[12, 11]]);
    expect(isDescendantOf(cut, 12, 10)).toBe(false);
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
  it('gives a container the processes under its init pid, per device', () => {
    const stat = attributeGpuStats(snapshot(), 1000);

    expect(stat.devices).toEqual([
      // pmon reported 60% and 8192 MiB for the container's only process here.
      {
        index: 0,
        gpu_percent: 60,
        memory_usage: 8192,
        memory_limit: 24,
        memory_percent: 33.33,
      },
      // pmon had no figures on this device, so the device's own 30% and
      // 2048 MiB stand in.
      {
        index: 1,
        gpu_percent: 30,
        memory_usage: 2048,
        memory_limit: 24,
        memory_percent: 8.33,
      },
    ]);
    expect(stat.gpu_percent).toBe(90);
    expect(stat.memory_usage).toBe(10240);
    expect(stat.memory_limit).toBe(48);
    expect(stat.memory_percent).toBe(20.83);
  });

  it('keeps another container and host processes out of the reading', () => {
    const stat = attributeGpuStats(snapshot(), 2000);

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
    expect(attributeGpuStats(snapshot(), 4000)).toEqual({
      gpu_percent: 0,
      memory_usage: 0,
      memory_limit: 0,
      memory_percent: 0,
      devices: [],
    });
  });

  it('stands every device in whole when pmon lists no process at all', () => {
    // What pmon prints where it cannot resolve the pids the driver reports:
    // the sidecar is not in the real host's pid namespace (podman in docker).
    const devices = parseGpuDevices(DEVICES);
    const unresolved: GpuSnapshot = {
      devices,
      processes: parseGpuProcesses(
        [
          '# gpu         pid   type     sm    mem    enc    dec     fb    command',
          '# Idx           #    C/G      %      %      %      %     MB    name',
          '    0           -     -      -      -      -      -      -    -',
          '    1           -     -      -      -      -      -      -    -',
        ].join('\n'),
        devices,
      ),
      parents: new Map(),
    };
    const stat = attributeGpuStats(unresolved, 1000);

    expect(stat.devices).toEqual([
      {
        index: 0,
        gpu_percent: 75,
        memory_usage: 12000,
        memory_limit: 24,
        memory_percent: 48.83,
      },
      {
        index: 1,
        gpu_percent: 30,
        memory_usage: 2048,
        memory_limit: 24,
        memory_percent: 8.33,
      },
    ]);
    expect(stat.gpu_percent).toBe(105);
    expect(stat.memory_usage).toBe(14048);
    expect(stat.memory_limit).toBe(48);
  });

  it('leaves out a GPU process whose ancestry does not reach the root', () => {
    const reading = snapshot();
    reading.parents = new Map([[1200, 1150]]); // 1150 exited mid-walk
    expect(attributeGpuStats(reading, 1000).devices).toEqual([]);
  });

  it('caps a device at 100% when several processes report utilisation', () => {
    const devices = parseGpuDevices(`0, ${GPU0}, 100, 20000, 24576\n`);
    const busy: GpuSnapshot = {
      devices,
      processes: parseGpuProcesses(
        [
          '# gpu         pid   type     sm    mem    enc    dec     fb    command',
          '    0        1100     C     70     40      -      -  10000    python',
          '    0        1200     C     70     40      -      -  10000    python',
        ].join('\n'),
        devices,
      ),
      parents: new Map([
        [1000, 1],
        [1100, 1000],
        [1200, 1000],
      ]),
    };
    const stat = attributeGpuStats(busy, 1000);
    expect(stat.devices[0].gpu_percent).toBe(100);
    expect(stat.memory_usage).toBe(20000);
  });
});
