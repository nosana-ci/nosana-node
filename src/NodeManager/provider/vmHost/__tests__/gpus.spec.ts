import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { detectHostGpus, hasPciAddress, resolveGpuSelection } from '../gpus.js';
import { useTmpDirs } from './fixtures.js';

const tmpDir = useTmpDirs();

/** A PCI device in a fake sysfs tree. */
interface FakePciDevice {
  bdf: string;
  /** PCI vendor id; defaults to NVIDIA (0x10de). */
  vendor?: string;
  /** PCI class; defaults to a VGA controller (0x030000). */
  cls?: string;
  /** Whether the device is bound to vfio-pci. */
  isVfioBound?: boolean;
}

/** Build a fake PCI sysfs tree with full control of vendor/class/driver. */
function pciSysfs(devices: FakePciDevice[]): string {
  const root = tmpDir('nos-sysfs-');
  const driverDir = path.join(root, 'drivers', 'vfio-pci');
  fs.mkdirSync(driverDir, { recursive: true });
  for (const device of devices) {
    const devDir = path.join(root, 'devices', device.bdf);
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, 'vendor'), `${device.vendor ?? '0x10de'}\n`);
    fs.writeFileSync(path.join(devDir, 'class'), `${device.cls ?? '0x030000'}\n`);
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
      { bdf: '0000:07:00.0', isVfioBound: true },
      { bdf: '0000:81:00.0', isVfioBound: true },
    ]);
    expect(detectHostGpus({ root, nvidiaSmi })).toEqual([
      { index: 0, bdf: '0000:07:00.0', isVfioBound: true },
      { index: 1, bdf: '0000:81:00.0', isVfioBound: true },
    ]);
  });

  it('falls back to a PCI-bus-order scan when nvidia-smi is unavailable', () => {
    const root = pciSysfs([
      { bdf: '0000:81:00.0', isVfioBound: true }, // out of order on purpose
      { bdf: '0000:07:00.0', isVfioBound: true },
      { bdf: '0000:08:00.0', isVfioBound: false },
    ]);
    expect(detectHostGpus({ root, nvidiaSmi: () => undefined })).toEqual([
      { index: 0, bdf: '0000:07:00.0', isVfioBound: true },
      { index: 1, bdf: '0000:08:00.0', isVfioBound: false },
      { index: 2, bdf: '0000:81:00.0', isVfioBound: true },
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

describe('resolveGpuSelection', () => {
  /** Three GPUs in PCI-bus order (no nvidia-smi): 0 and 2 on vfio-pci, 1 not. */
  function hostSysfs(): string {
    return pciSysfs([
      { bdf: '0000:07:00.0', isVfioBound: true },
      { bdf: '0000:08:00.0', isVfioBound: false },
      { bdf: '0000:81:00.0', isVfioBound: true },
    ]);
  }
  const resolve = (gpuSelection: string | undefined) =>
    resolveGpuSelection(gpuSelection, { root: hostSysfs(), nvidiaSmi: () => undefined });

  it("'all' returns every vfio-bound GPU", () => {
    expect(resolve('all')).toEqual(['0000:07:00.0', '0000:81:00.0']);
  });

  it('undefined (default) behaves like all', () => {
    expect(resolve(undefined)).toEqual(['0000:07:00.0', '0000:81:00.0']);
  });

  it("'all' finds the vfio-bound GPUs where nvidia-smi lists only the host's own", () => {
    // nvidia-smi sees only the GPU left on its driver.
    const nvidiaSmi = () => '0, 00000000:08:00.0\n';

    expect(resolveGpuSelection('all', { root: hostSysfs(), nvidiaSmi })).toEqual([
      '0000:07:00.0',
      '0000:81:00.0',
    ]);
  });

  it("'all' leaves out a vfio-bound device that is not an NVIDIA GPU", () => {
    const root = pciSysfs([
      { bdf: '0000:07:00.0', isVfioBound: true },
      { bdf: '0000:07:00.1', cls: '0x040300', isVfioBound: true }, // its HDMI audio
      { bdf: '0000:09:00.0', vendor: '0x8086', isVfioBound: true }, // a NIC
    ]);

    expect(resolveGpuSelection('all', { root, nvidiaSmi: () => undefined })).toEqual([
      '0000:07:00.0',
    ]);
  });

  it('resolves NVIDIA indices to their GPUs’ BDFs, in the order given', () => {
    expect(resolve('2,0')).toEqual(['0000:81:00.0', '0000:07:00.0']);
  });

  it('resolves an index by nvidia-smi’s mapping where the driver answers', () => {
    const root = hostSysfs();
    const nvidiaSmi = () => '0, 00000000:81:00.0\n1, 00000000:07:00.0\n';
    expect(resolveGpuSelection('1', { root, nvidiaSmi })).toEqual(['0000:07:00.0']);
  });

  it('takes a PCI address in sysfs form as is', () => {
    expect(resolve('0000:81:00.0')).toEqual(['0000:81:00.0']);
  });

  it('normalises a PCI address in nvidia-smi’s 8-digit-domain form', () => {
    expect(resolve('00000000:81:00.0, 0')).toEqual(['0000:81:00.0', '0000:07:00.0']);
  });

  it('refuses an index with no GPU, naming it', () => {
    expect(() => resolve('0,9')).toThrow('--gpu 9 names no GPU on this host');
  });

  it('refuses an index whose GPU is not bound to vfio-pci, naming it', () => {
    expect(() => resolve('1')).toThrow(
      '--gpu 1: GPU 0000:08:00.0 is not bound to vfio-pci; bind it to vfio-pci to pass it to a VM',
    );
  });

  it('refuses a PCI address not bound to vfio-pci, naming it', () => {
    expect(() => resolve('0000:08:00.0')).toThrow(
      '--gpu 0000:08:00.0: GPU 0000:08:00.0 is not bound to vfio-pci',
    );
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
