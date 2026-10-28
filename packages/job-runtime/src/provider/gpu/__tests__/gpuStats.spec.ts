import { describe, it, expect } from 'vitest';

import { gpuStats, parseGpuDevices } from '../gpuStats.js';

const GPU0 = 'GPU-aaaaaaaa-0000-0000-0000-000000000000';
const GPU1 = 'GPU-bbbbbbbb-0000-0000-0000-000000000000';

const DEVICES = [`1, ${GPU1}, 30, 2048, 24576`, `0, ${GPU0}, 75, 12000, 24576`, ''].join(
  '\n',
);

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

describe('gpuStats', () => {
  it('reports every device in whole, in index order', () => {
    const stat = gpuStats(parseGpuDevices(DEVICES));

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
    expect(stat.memory_percent).toBe(28.58);
  });

  it('reports zeros with no devices', () => {
    expect(gpuStats(new Map())).toEqual({
      gpu_percent: 0,
      memory_usage: 0,
      memory_limit: 0,
      memory_percent: 0,
      devices: [],
    });
  });

  it('caps a device at 100%', () => {
    const stat = gpuStats(parseGpuDevices(`0, ${GPU0}, 120, 20000, 24576\n`));
    expect(stat.devices[0].gpu_percent).toBe(100);
  });
});
