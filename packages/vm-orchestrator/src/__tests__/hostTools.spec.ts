import { describe, expect, it, vi } from 'vitest';

import { qemuSupportsIommufd, requiredHostTools } from '../hostTools.js';
import type { VmSpec } from '../VmSpec.js';

const QEMU_TOOLS = ['qemu-system-x86_64', 'qemu-img', 'socat', 'genisoimage'];

describe('requiredHostTools', () => {
  const spec: VmSpec = { vcpus: 2, memoryMiB: 2048, gpus: [] };

  it('needs QEMU’s tools for a VM without GPUs, reading no NUMA node', () => {
    const readNumaNode = vi.fn(() => 1);
    expect(requiredHostTools(spec, readNumaNode)).toEqual(QEMU_TOOLS);
    expect(readNumaNode).not.toHaveBeenCalled();
  });

  it('adds numactl when the first GPU is on a NUMA node', () => {
    const readNumaNode = vi.fn((bdf: string) => (bdf === '0000:81:00.0' ? 1 : undefined));
    const gpuVm = { ...spec, gpus: ['0000:81:00.0', '0000:07:00.0'] };
    expect(requiredHostTools(gpuVm, readNumaNode)).toEqual([...QEMU_TOOLS, 'numactl']);
  });

  it('needs no numactl when the first GPU has no NUMA node (single-node host)', () => {
    const gpuVm = { ...spec, gpus: ['0000:07:00.0'] };
    expect(requiredHostTools(gpuVm, () => undefined)).toEqual(QEMU_TOOLS);
  });
});

describe('qemuSupportsIommufd', () => {
  it('finds iommufd among the objects QEMU 9.0 or newer can create', () => {
    const run = vi.fn(
      () => 'List of user creatable objects:\n  authz-list\n  iommufd\n  memory-backend-file\n',
    );
    expect(qemuSupportsIommufd(run)).toBe(true);
    expect(run).toHaveBeenCalledWith('qemu-system-x86_64', ['-object', 'help']);
  });

  it('finds none in the list of a QEMU before 9.0 (6.2, 8.2)', () => {
    const run = () => 'List of user creatable objects:\n  authz-list\n  memory-backend-file\n';
    expect(qemuSupportsIommufd(run)).toBe(false);
  });

  it('answers false when QEMU cannot run', () => {
    const run = () => {
      throw new Error('spawnSync qemu-system-x86_64 ENOENT');
    };
    expect(qemuSupportsIommufd(run)).toBe(false);
  });
});
