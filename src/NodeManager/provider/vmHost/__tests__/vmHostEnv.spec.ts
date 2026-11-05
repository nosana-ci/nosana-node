import { describe, expect, it } from 'vitest';

import { readVmHostEnv } from '../vmHostEnv.js';

describe('readVmHostEnv', () => {
  it('reads every VM_* variable, counts as integers and sizes as given', () => {
    expect(
      readVmHostEnv({
        VM_NODE_CPUS: '8',
        VM_NODE_MEMORY: '32G',
        VM_HOST_RESERVE_CPUS: '0',
        VM_HOST_RESERVE_MEMORY: '1G',
      }),
    ).toEqual({
      nodeCpus: 8,
      nodeMemory: '32G',
      hostReserveCpus: 0,
      hostReserveMemory: '1G',
    });
  });

  it('reads a count that is not a valid integer as unset', () => {
    const env = readVmHostEnv({ VM_NODE_CPUS: '0', VM_HOST_RESERVE_CPUS: '-1' });
    expect(env.nodeCpus).toBeUndefined();
    expect(env.hostReserveCpus).toBeUndefined();
    expect(readVmHostEnv({ VM_NODE_CPUS: '2.5' }).nodeCpus).toBeUndefined();
  });
});
