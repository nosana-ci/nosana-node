import { describe, expect, it } from 'vitest';

import { readVmHostEnv } from '../vmHostEnv.js';

describe('readVmHostEnv', () => {
  it('reads every VM_* variable, counts as integers and sizes as given', () => {
    expect(
      readVmHostEnv({
        VM_VFIO_GPUS: '0000:0a:00.0, 0000:0b:00.0',
        VM_WORK_ROOT: '/mnt/md1/vm',
        VM_NODE_CPUS: '8',
        VM_NODE_MEMORY: '32G',
        VM_NODE_DISK: '500G',
        VM_HOST_RESERVE_CPUS: '0',
        VM_HOST_RESERVE_MEMORY: '1G',
        VM_HOST_RESERVE_DISK: '20G',
        VM_NUMA_NODE: '1',
        VM_GPU_POWER_LIMIT: '450',
      }),
    ).toEqual({
      vfioGpus: ['0000:0a:00.0', '0000:0b:00.0'],
      workRoot: '/mnt/md1/vm',
      nodeCpus: 8,
      nodeMemory: '32G',
      nodeDisk: '500G',
      hostReserveCpus: 0,
      hostReserveMemory: '1G',
      hostReserveDisk: '20G',
      numaNode: 1,
      gpuPowerLimitWatts: 450,
    });
  });

  it('reads an empty VM_VFIO_GPUS as no GPUs, and an unset one as none chosen', () => {
    expect(readVmHostEnv({ VM_VFIO_GPUS: '' }).vfioGpus).toEqual([]);
    expect(readVmHostEnv({}).vfioGpus).toBeUndefined();
  });

  it('reads an empty VM_WORK_ROOT as unset', () => {
    expect(readVmHostEnv({ VM_WORK_ROOT: '' }).workRoot).toBeUndefined();
  });

  it('reads a count that is not a valid integer as unset', () => {
    const env = readVmHostEnv({
      VM_NODE_CPUS: '0',
      VM_HOST_RESERVE_CPUS: '-1',
      VM_NUMA_NODE: 'one',
      VM_GPU_POWER_LIMIT: '2.5',
    });
    expect(env.nodeCpus).toBeUndefined();
    expect(env.hostReserveCpus).toBeUndefined();
    expect(env.numaNode).toBeUndefined();
    expect(env.gpuPowerLimitWatts).toBeUndefined();
  });
});
