import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { detectHostGpus, readPciNumaNode, resolveGpuPassthrough, type HostGpu } from '../gpus.js';
import { useTmpDirs } from './fixtures.js';

const tmpDir = useTmpDirs();

/** A PCI device in a fake sysfs tree. */
interface FakePciDevice {
  bdf: string;
  /** PCI vendor id; defaults to NVIDIA (0x10de). */
  vendor?: string;
  /** PCI class; defaults to a VGA controller (0x030000). */
  cls?: string;
  numa?: number;
  /** Whether the device is bound to vfio-pci. */
  isVfioBound?: boolean;
}

/** Build a fake PCI sysfs tree with full control of vendor/class/numa/driver. */
function pciSysfs(devices: FakePciDevice[]): string {
  const root = tmpDir('nos-sysfs-');
  const driverDir = path.join(root, 'drivers', 'vfio-pci');
  fs.mkdirSync(driverDir, { recursive: true });
  for (const device of devices) {
    const devDir = path.join(root, 'devices', device.bdf);
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'vendor'), `${device.vendor ?? '0x10de'}\n`);
    fs.writeFileSync(path.join(devDir, 'class'), `${device.cls ?? '0x030000'}\n`);
    if (device.numa !== undefined) {
      fs.writeFileSync(path.join(devDir, 'numa_node'), `${device.numa}\n`);
    }
    if (device.isVfioBound) fs.writeFileSync(path.join(driverDir, device.bdf), '');
  }
  return root;
}

describe('detectHostGpus', () => {
  it('uses nvidia-smi for the authoritative index↔BDF, enriched from sysfs', () => {
    // nvidia-smi reports an 8-digit domain + an order that need not match BDF
    // sort; we honour its index, and normalise the BDF to sysfs form.
    const nvidiaSmi = () => '1, 00000000:81:00.0\n0, 00000000:07:00.0\n';
    const root = pciSysfs([
      { bdf: '0000:07:00.0', numa: 0, isVfioBound: true },
      { bdf: '0000:81:00.0', numa: 1, isVfioBound: true },
    ]);
    expect(detectHostGpus({ root, nvidiaSmi })).toEqual([
      { index: 0, bdf: '0000:07:00.0', numaNode: 0, isVfioBound: true },
      { index: 1, bdf: '0000:81:00.0', numaNode: 1, isVfioBound: true },
    ]);
  });

  it('falls back to a PCI-bus-order scan when nvidia-smi is unavailable', () => {
    const root = pciSysfs([
      { bdf: '0000:81:00.0', numa: 1, isVfioBound: true }, // out of order on purpose
      { bdf: '0000:07:00.0', numa: 0, isVfioBound: true },
      { bdf: '0000:08:00.0', numa: 0, isVfioBound: false },
    ]);
    expect(detectHostGpus({ root, nvidiaSmi: () => undefined })).toEqual([
      { index: 0, bdf: '0000:07:00.0', numaNode: 0, isVfioBound: true },
      { index: 1, bdf: '0000:08:00.0', numaNode: 0, isVfioBound: false },
      { index: 2, bdf: '0000:81:00.0', numaNode: 1, isVfioBound: true },
    ]);
  });

  it('the PCI fallback skips non-NVIDIA devices and non-display classes', () => {
    const root = pciSysfs([
      { bdf: '0000:07:00.0' }, // NVIDIA GPU (defaults)
      { bdf: '0000:07:00.1', cls: '0x040300' }, // NVIDIA HDMI audio — not a GPU
      { bdf: '0000:09:00.0', vendor: '0x8086' }, // Intel — not NVIDIA
    ]);
    expect(detectHostGpus({ root, nvidiaSmi: () => undefined }).map((gpu) => gpu.bdf)).toEqual([
      '0000:07:00.0',
    ]);
  });

  it('returns [] when neither nvidia-smi nor PCI sysfs yields GPUs', () => {
    expect(detectHostGpus({ root: '/no/such/sysfs', nvidiaSmi: () => undefined })).toEqual([]);
  });
});

describe('resolveGpuPassthrough', () => {
  const gpus: HostGpu[] = [
    { index: 0, bdf: '0000:07:00.0', numaNode: 0, isVfioBound: true },
    { index: 1, bdf: '0000:08:00.0', numaNode: 0, isVfioBound: false },
    { index: 2, bdf: '0000:81:00.0', numaNode: 1, isVfioBound: true },
  ];

  it("'all' returns every vfio-bound GPU", () => {
    expect(resolveGpuPassthrough('all', gpus)).toEqual(['0000:07:00.0', '0000:81:00.0']);
  });

  it('undefined (default) behaves like all', () => {
    expect(resolveGpuPassthrough(undefined, gpus)).toEqual(['0000:07:00.0', '0000:81:00.0']);
  });

  it('resolves an NVIDIA index list to vfio BDFs', () => {
    expect(resolveGpuPassthrough('2,0', gpus)).toEqual(['0000:81:00.0', '0000:07:00.0']);
  });

  it('skips an index that is not bound to vfio-pci', () => {
    expect(resolveGpuPassthrough('1', gpus)).toEqual([]);
  });

  it('skips an out-of-range index', () => {
    expect(resolveGpuPassthrough('0,9', gpus)).toEqual(['0000:07:00.0']);
  });
});

describe('readPciNumaNode', () => {
  /** A sysfs tree with one device whose numa_node reads `numa`. */
  function deviceWithNuma(bdf: string, numa: string): string {
    const root = tmpDir('nos-sysfs-');
    const devDir = path.join(root, 'devices', bdf);
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'numa_node'), `${numa}\n`);
    return root;
  }

  it('reads the device NUMA node from sysfs', () => {
    const root = deviceWithNuma('0000:07:00.0', '1');
    expect(readPciNumaNode('0000:07:00.0', root)).toBe(1);
  });

  it('treats -1 (no NUMA / single node) as undefined', () => {
    const root = deviceWithNuma('0000:07:00.0', '-1');
    expect(readPciNumaNode('0000:07:00.0', root)).toBeUndefined();
  });

  it('returns undefined when the device has no numa_node file', () => {
    expect(readPciNumaNode('0000:07:00.0', tmpDir('nos-sysfs-'))).toBeUndefined();
  });
});
