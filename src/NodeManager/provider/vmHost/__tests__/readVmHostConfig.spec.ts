import os from 'os';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readVmHostConfig } from '../readVmHostConfig.js';
import { isolateVmHostEnv } from './fixtures.js';

isolateVmHostEnv();

describe('readVmHostConfig', () => {
  // The repo dir: on disk wherever the tests run, unlike a tmpfs /tmp.
  beforeEach(() => {
    process.env.VM_WORK_ROOT = process.cwd();
  });

  it('takes the work root from VM_WORK_ROOT, else the OS tmpdir', () => {
    expect(readVmHostConfig().workRoot).toBe(process.cwd());
    delete process.env.VM_WORK_ROOT;
    const tmpdir = vi.spyOn(os, 'tmpdir').mockReturnValue(process.cwd());
    try {
      expect(readVmHostConfig().workRoot).toBe(process.cwd());
      expect(tmpdir).toHaveBeenCalled();
    } finally {
      tmpdir.mockRestore();
    }
  });

  it('VM_VFIO_GPUS overrides detection', () => {
    process.env.VM_VFIO_GPUS = '0000:0a:00.0, 0000:0b:00.0';
    expect(readVmHostConfig().vfioGpus).toEqual(['0000:0a:00.0', '0000:0b:00.0']);
  });

  it('an empty VM_VFIO_GPUS disables passthrough (does not auto-detect)', () => {
    process.env.VM_VFIO_GPUS = '';
    expect(readVmHostConfig().vfioGpus).toEqual([]);
  });

  it('reads the disk budget and reserve from the environment', () => {
    process.env.VM_HOST_RESERVE_DISK = '20G';
    process.env.VM_NODE_DISK = '500G';
    const cfg = readVmHostConfig();
    expect(cfg.diskReserveMiB).toBe(20480);
    expect(cfg.diskCapacityMiB).toBe(512000);
  });

  it('takes the node budget from CLI opts (--cores/--ram/--disk, GiB)', () => {
    process.env.VM_NODE_DISK = '500G'; // CLI --disk wins over env
    const cfg = readVmHostConfig({ cores: 6, ram: 32, disk: 800 });
    expect(cfg.resources).toEqual({ vcpus: 6, memoryMiB: 32 * 1024 });
    expect(cfg.diskCapacityMiB).toBe(800 * 1024);
  });

  it('takes the GPU power limit from --gpu-power-limit, then VM_GPU_POWER_LIMIT', () => {
    expect(readVmHostConfig().gpuPowerLimitWatts).toBeUndefined();
    process.env.VM_GPU_POWER_LIMIT = '500';
    expect(readVmHostConfig().gpuPowerLimitWatts).toBe(500);
    expect(readVmHostConfig({ gpuPowerLimit: 450 }).gpuPowerLimitWatts).toBe(450);
  });

  it('surfaces VM_NUMA_NODE', () => {
    process.env.VM_NUMA_NODE = '0';
    expect(readVmHostConfig().numaNode).toBe(0);
  });

  it('leaves NUMA node unset by default and exposes an empty GPU NUMA map', () => {
    const cfg = readVmHostConfig();
    expect(cfg.numaNode).toBeUndefined();
    expect(cfg.vfioGpuNuma).toEqual({});
  });
});
