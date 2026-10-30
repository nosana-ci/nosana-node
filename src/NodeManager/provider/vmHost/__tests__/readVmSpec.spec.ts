import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { readVmSpec } from '../readVmSpec.js';
import { isolateVmHostEnv, useTmpDirs } from './fixtures.js';

isolateVmHostEnv();
const tmpDir = useTmpDirs();

/** GPU sources with one NVIDIA GPU at 0000:07:00.0. */
function oneGpu() {
  const root = tmpDir('nos-sysfs-');
  const devDir = path.join(root, 'devices', '0000:07:00.0');
  fs.mkdirSync(devDir, { recursive: true });
  fs.writeFileSync(path.join(devDir, 'vendor'), '0x10de\n');
  fs.writeFileSync(path.join(devDir, 'class'), '0x030000\n');
  return { root };
}

describe('readVmSpec', () => {
  it('reads the VM from --cores, --ram and --disk (GiB) and the --gpu selection', () => {
    expect(readVmSpec({ cores: 6, ram: 32, disk: 800, gpu: '0' }, oneGpu())).toEqual({
      vcpus: 6,
      memoryMiB: 32 * 1024,
      gpus: ['0000:07:00.0'],
      diskMiB: 800 * 1024,
    });
  });

  it('leaves the disk unsized without --disk, and passes every GPU by default', () => {
    const spec = readVmSpec({ cores: 2, ram: 4 }, oneGpu());
    expect(spec.diskMiB).toBeUndefined();
    expect(spec.gpus).toEqual(['0000:07:00.0']);
  });

  it('takes the vCPU/memory budget from VM_NODE_CPUS/VM_NODE_MEMORY without the flags', () => {
    process.env.VM_NODE_CPUS = '8';
    process.env.VM_NODE_MEMORY = '16G';
    expect(readVmSpec({}, oneGpu())).toMatchObject({ vcpus: 8, memoryMiB: 16384 });
  });

  it('refuses a --gpu entry that names no GPU', () => {
    expect(() => readVmSpec({ gpu: '3' }, oneGpu())).toThrow('--gpu 3 names no NVIDIA GPU');
  });
});
