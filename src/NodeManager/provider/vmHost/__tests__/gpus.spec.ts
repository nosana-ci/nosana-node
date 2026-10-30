import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { hasPciAddress, resolveGpuSelection } from '../gpus.js';
import { useTmpDirs } from './fixtures.js';

const tmpDir = useTmpDirs();

/** A PCI device in a fake sysfs tree. */
interface FakePciDevice {
  bdf: string;
  /** PCI vendor id; defaults to NVIDIA (0x10de). */
  vendor?: string;
  /** PCI class; defaults to a VGA controller (0x030000). */
  cls?: string;
}

/** Build a fake PCI sysfs tree with full control of vendor/class. */
function pciSysfs(devices: FakePciDevice[]): string {
  const root = tmpDir('nos-sysfs-');
  for (const device of devices) {
    const devDir = path.join(root, 'devices', device.bdf);
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'vendor'), `${device.vendor ?? '0x10de'}\n`);
    fs.writeFileSync(path.join(devDir, 'class'), `${device.cls ?? '0x030000'}\n`);
  }
  return root;
}

describe('resolveGpuSelection', () => {
  /** Three GPUs, listed out of PCI-bus order on purpose, beside non-GPU devices. */
  function hostSysfs(): string {
    return pciSysfs([
      { bdf: '0000:81:00.0' },
      { bdf: '0000:07:00.0' },
      { bdf: '0000:07:00.1', cls: '0x040300' }, // its HDMI audio: not a GPU
      { bdf: '0000:08:00.0' },
      { bdf: '0000:09:00.0', vendor: '0x8086' }, // a NIC: not NVIDIA
    ]);
  }
  const resolve = (gpuSelection: string | undefined) =>
    resolveGpuSelection(gpuSelection, { root: hostSysfs() });

  it("'all' returns every NVIDIA GPU, in PCI-bus order", () => {
    expect(resolve('all')).toEqual(['0000:07:00.0', '0000:08:00.0', '0000:81:00.0']);
  });

  it('undefined (default) behaves like all', () => {
    expect(resolve(undefined)).toEqual(['0000:07:00.0', '0000:08:00.0', '0000:81:00.0']);
  });

  it('returns no GPUs on a host without them', () => {
    expect(resolveGpuSelection('all', { root: '/no/such/sysfs' })).toEqual([]);
  });

  it('resolves NVIDIA indices in PCI-bus order, in the order given', () => {
    expect(resolve('2,0')).toEqual(['0000:81:00.0', '0000:07:00.0']);
  });

  it('takes a PCI address in sysfs form as is', () => {
    expect(resolve('0000:81:00.0')).toEqual(['0000:81:00.0']);
  });

  it('normalises a PCI address in nvidia-smi’s 8-digit-domain form', () => {
    expect(resolve('00000000:81:00.0, 0')).toEqual(['0000:81:00.0', '0000:07:00.0']);
  });

  it('refuses an index with no GPU, naming it', () => {
    expect(() => resolve('0,9')).toThrow('--gpu 9 names no NVIDIA GPU on this host');
  });

  it('refuses a PCI address that is not an NVIDIA GPU, naming it', () => {
    expect(() => resolve('0000:07:00.1')).toThrow(
      '--gpu 0000:07:00.1 names no NVIDIA GPU on this host',
    );
    expect(() => resolve('0000:42:00.0')).toThrow('--gpu 0000:42:00.0 names no NVIDIA GPU');
  });
});

describe('hasPciAddress', () => {
  it('tells a selection naming a PCI address from indices and all', () => {
    expect(hasPciAddress('0,0000:81:00.0')).toBe(true);
    expect(hasPciAddress('00000000:81:00.0')).toBe(true);
    expect(hasPciAddress('0,1')).toBe(false);
    expect(hasPciAddress('all')).toBe(false);
    expect(hasPciAddress(undefined)).toBe(false);
  });
});
