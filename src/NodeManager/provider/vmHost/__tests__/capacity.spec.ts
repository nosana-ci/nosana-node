import os from 'os';
import { describe, expect, it } from 'vitest';

import { detectVmCapacity, readDiskBudget } from '../capacity.js';
import type { VmNodeOptions } from '../VmHostConfig.js';
import { readVmHostEnv } from '../vmHostEnv.js';

/** The node's capacity with these CLI limits and `VM_*` variables. */
function capacity(env: NodeJS.ProcessEnv, options: VmNodeOptions = {}) {
  return detectVmCapacity(options, readVmHostEnv(env));
}

describe('detectVmCapacity', () => {
  // Assert the buffer formula against the host the test runs on, rather than
  // baking in magic numbers, so it holds on any CI machine.
  const totalCpus = os.cpus().length;
  const totalMiB = Math.floor(os.totalmem() / (1024 * 1024));

  it('reserves a host buffer from total capacity by default', () => {
    const { vcpus, memoryMiB } = capacity({});
    expect(vcpus).toBe(Math.max(1, totalCpus - 1));
    const reserve = Math.max(2048, Math.floor(totalMiB * 0.1));
    expect(memoryMiB).toBe(Math.max(512, totalMiB - reserve));
    // Always leaves something for the host (unless the host is truly tiny).
    expect(vcpus).toBeLessThanOrEqual(totalCpus);
    expect(memoryMiB).toBeLessThan(totalMiB);
  });

  it('honours VM_HOST_RESERVE_CPUS, including 0 (give the host nothing)', () => {
    expect(capacity({ VM_HOST_RESERVE_CPUS: '0' }).vcpus).toBe(totalCpus);
  });

  it('honours VM_HOST_RESERVE_MEMORY as a size string', () => {
    expect(capacity({ VM_HOST_RESERVE_MEMORY: '1G' }).memoryMiB).toBe(
      Math.max(512, totalMiB - 1024),
    );
  });

  it('never drops below the 1 vCPU / 512 MiB floor', () => {
    const env = {
      VM_HOST_RESERVE_CPUS: String(totalCpus + 10),
      VM_HOST_RESERVE_MEMORY: `${totalMiB + 4096}M`,
    };
    expect(capacity(env)).toEqual({ vcpus: 1, memoryMiB: 512 });
  });

  it('uses an explicit VM_NODE_CPUS/VM_NODE_MEMORY budget verbatim', () => {
    // Several nodes split one host by each pinning a slice — the explicit
    // budget is used as-is, with no host reserve subtracted.
    expect(capacity({ VM_NODE_CPUS: '8', VM_NODE_MEMORY: '32G' })).toEqual({
      vcpus: 8,
      memoryMiB: 32768,
    });
  });

  it('ignores the host reserve when an explicit node budget is set', () => {
    expect(capacity({ VM_NODE_CPUS: '4', VM_HOST_RESERVE_CPUS: '2' }).vcpus).toBe(4);
  });

  it('takes --cores/--ram (GiB) from CLI opts over env and auto-detect', () => {
    // CLI wins over env.
    expect(capacity({ VM_NODE_CPUS: '4' }, { cores: 6, ram: 32 })).toEqual({
      vcpus: 6,
      memoryMiB: 32 * 1024,
    });
  });
});

describe('readDiskBudget', () => {
  it('parses the disk reserve and node disk budget as MiB sizes', () => {
    const env = readVmHostEnv({ VM_HOST_RESERVE_DISK: '20G', VM_NODE_DISK: '500G' });
    expect(readDiskBudget({}, env)).toEqual({ diskReserveMiB: 20480, diskCapacityMiB: 512000 });
  });

  it('leaves disk reserve/budget undefined when unset (hypervisor defaults apply)', () => {
    const budget = readDiskBudget({}, readVmHostEnv({}));
    expect(budget.diskReserveMiB).toBeUndefined();
    expect(budget.diskCapacityMiB).toBeUndefined();
  });

  it('takes --disk (GiB) over VM_NODE_DISK', () => {
    const env = readVmHostEnv({ VM_NODE_DISK: '500G' });
    expect(readDiskBudget({ disk: 800 }, env).diskCapacityMiB).toBe(800 * 1024);
  });
});
