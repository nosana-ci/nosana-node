import fs from 'fs/promises';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';

import { bindGpusToVfio, type VfioHost } from '../vfioBinding.js';
import { tempRoot } from './hypervisorHarness.js';

const GPU = '0000:01:00.0';
const GPU_AUDIO = '0000:01:00.1';

/** A PCI device in the fake sysfs. */
interface FakeDevice {
  bdf: string;
  /** The driver it is bound to; none when undefined. */
  driver?: string;
  /** PCI class; a VGA controller by default. */
  cls?: string;
}

/**
 * A fake sysfs PCI root whose devices share one IOMMU group, and a host over it that acts as
 * the kernel does: an unbind drops the device's driver, a probe binds the overridden one.
 */
async function fakeHost(devices: FakeDevice[], options: { hasIommuGroup?: boolean } = {}) {
  const { hasIommuGroup = true } = options;
  const pciRoot = await tempRoot('vfio-sysfs-');
  const overrides = new Map<string, string>();
  const writes: Array<[string, string]> = [];
  const bindDriver = async (bdf: string, driver: string) => {
    await fs.mkdir(path.join(pciRoot, 'drivers', driver), { recursive: true });
    await fs.symlink(`../../drivers/${driver}`, path.join(pciRoot, 'devices', bdf, 'driver'));
  };
  for (const { bdf, driver, cls = '0x030000' } of devices) {
    await fs.mkdir(path.join(pciRoot, 'devices', bdf), { recursive: true });
    await fs.writeFile(path.join(pciRoot, 'devices', bdf, 'class'), `${cls}\n`);
    if (driver) await bindDriver(bdf, driver);
    if (hasIommuGroup) {
      await fs.mkdir(path.join(pciRoot, 'devices', bdf, 'iommu_group', 'devices'), {
        recursive: true,
      });
    }
  }
  if (hasIommuGroup) {
    for (const { bdf } of devices) {
      for (const member of devices) {
        await fs.writeFile(
          path.join(pciRoot, 'devices', bdf, 'iommu_group', 'devices', member.bdf),
          '',
        );
      }
    }
  }
  const writeSysfs = vi.fn(async (file: string, value: string) => {
    writes.push([path.relative(pciRoot, file), value]);
    const relative = path.relative(pciRoot, file).split(path.sep);
    if (relative.at(-1) === 'driver_override') overrides.set(relative[1], value);
    if (relative.at(-1) === 'unbind')
      await fs.unlink(path.join(pciRoot, 'devices', value, 'driver'));
    if (relative[0] === 'drivers_probe' && overrides.get(value)) {
      await bindDriver(value, overrides.get(value) ?? '');
    }
  });
  const iommufdDevice = path.join(pciRoot, 'dev-iommu');
  const host: VfioHost = {
    pciRoot,
    iommufdDevice,
    loadModule: vi.fn(async (name: string) => {
      if (name === 'vfio-pci') {
        await fs.mkdir(path.join(pciRoot, 'drivers', 'vfio-pci'), { recursive: true });
      }
      if (name === 'iommufd') await fs.writeFile(iommufdDevice, '');
    }),
    writeSysfs,
    findHolders: vi.fn(async () => []),
    releasePersistence: vi.fn(async () => {
      // No persistence daemon on the fake host.
    }),
  };
  const driverOf = async (bdf: string) =>
    path.basename(await fs.readlink(path.join(pciRoot, 'devices', bdf, 'driver')));
  return { host, writes, driverOf };
}

describe('bindGpusToVfio', () => {
  it('moves the GPU and its audio function from their host drivers to vfio-pci', async () => {
    const { host, writes, driverOf } = await fakeHost([
      { bdf: GPU, driver: 'nvidia' },
      { bdf: GPU_AUDIO, driver: 'snd_hda_intel', cls: '0x040300' },
    ]);

    await bindGpusToVfio([GPU], host);

    expect(await driverOf(GPU)).toBe('vfio-pci');
    expect(await driverOf(GPU_AUDIO)).toBe('vfio-pci');
    expect(writes).toEqual([
      [`devices/${GPU}/driver_override`, 'vfio-pci'],
      [`devices/${GPU}/driver/unbind`, GPU],
      ['drivers_probe', GPU],
      [`devices/${GPU_AUDIO}/driver_override`, 'vfio-pci'],
      [`devices/${GPU_AUDIO}/driver/unbind`, GPU_AUDIO],
      ['drivers_probe', GPU_AUDIO],
    ]);
    expect(host.loadModule).toHaveBeenCalledWith('vfio-pci');
    expect(host.loadModule).toHaveBeenCalledWith('iommufd');
  });

  it('binds a function with no driver, without an unbind', async () => {
    const { host, writes, driverOf } = await fakeHost([{ bdf: GPU }]);

    await bindGpusToVfio([GPU], host);

    expect(await driverOf(GPU)).toBe('vfio-pci');
    expect(writes).toEqual([
      [`devices/${GPU}/driver_override`, 'vfio-pci'],
      ['drivers_probe', GPU],
    ]);
  });

  it('leaves a GPU already on vfio-pci as it is', async () => {
    const { host, writes } = await fakeHost([
      { bdf: GPU, driver: 'vfio-pci' },
      { bdf: GPU_AUDIO, driver: 'vfio-pci', cls: '0x040300' },
    ]);
    await fs.writeFile(host.iommufdDevice, '');

    await bindGpusToVfio([GPU], host);

    expect(writes).toEqual([]);
    expect(host.loadModule).not.toHaveBeenCalled();
    expect(host.releasePersistence).not.toHaveBeenCalled();
  });

  it('loads iommufd for a GPU already on vfio-pci when its device is missing', async () => {
    const { host } = await fakeHost([{ bdf: GPU, driver: 'vfio-pci' }]);

    await bindGpusToVfio([GPU], host);

    expect(host.loadModule).toHaveBeenCalledTimes(1);
    expect(host.loadModule).toHaveBeenCalledWith('iommufd');
  });

  it('does nothing for a VM without GPUs', async () => {
    const { host, writes } = await fakeHost([{ bdf: GPU, driver: 'nvidia' }]);

    await bindGpusToVfio([], host);

    expect(writes).toEqual([]);
    expect(host.loadModule).not.toHaveBeenCalled();
  });

  it('refuses a GPU with no IOMMU group, saying to turn the IOMMU on', async () => {
    const { host, writes } = await fakeHost([{ bdf: GPU, driver: 'nvidia' }], {
      hasIommuGroup: false,
    });

    await expect(bindGpusToVfio([GPU], host)).rejects.toThrow(
      `GPU ${GPU} has no IOMMU group: turn the IOMMU on`,
    );
    expect(writes).toEqual([]);
  });

  it('refuses a GPU whose IOMMU group holds another slot’s device on a host driver', async () => {
    const { host, writes, driverOf } = await fakeHost([
      { bdf: GPU, driver: 'nvidia' },
      { bdf: '0000:02:00.0', driver: 'igb', cls: '0x020000' },
    ]);

    await expect(bindGpusToVfio([GPU], host)).rejects.toThrow(
      `GPU ${GPU} shares its IOMMU group with 0000:02:00.0 (driver igb)`,
    );
    expect(writes).toEqual([]);
    expect(await driverOf(GPU)).toBe('nvidia');
  });

  it('lets a bridge and a driverless device of another slot share the group', async () => {
    const { host, driverOf } = await fakeHost([
      { bdf: GPU, driver: 'nvidia' },
      { bdf: '0000:00:01.0', driver: 'pcieport', cls: '0x060400' },
      { bdf: '0000:02:00.0', cls: '0x020000' },
    ]);

    await bindGpusToVfio([GPU], host);

    expect(await driverOf(GPU)).toBe('vfio-pci');
    expect(await driverOf('0000:00:01.0')).toBe('pcieport');
  });

  it('refuses a GPU a process still uses, after asking the persistence daemon to let go', async () => {
    const { host, writes, driverOf } = await fakeHost([{ bdf: GPU, driver: 'nvidia' }]);
    host.findHolders = vi.fn(async () => ['812 (Xorg)']);

    await expect(bindGpusToVfio([GPU], host)).rejects.toThrow(
      `GPU ${GPU} is in use by 812 (Xorg): stop them, or pass another GPU with --gpu`,
    );
    expect(host.releasePersistence).toHaveBeenCalledWith(GPU);
    expect(writes).toEqual([]);
    expect(await driverOf(GPU)).toBe('nvidia');
  });

  it('fails, naming the driver, when the probe leaves the device elsewhere', async () => {
    const { host } = await fakeHost([{ bdf: GPU, driver: 'nvidia' }]);
    host.writeSysfs = vi.fn(async () => {
      // The kernel takes the writes but keeps the device where it was.
    });

    await expect(bindGpusToVfio([GPU], host)).rejects.toThrow(
      `Failed to bind ${GPU} to vfio-pci: its driver is nvidia`,
    );
  });

  it('fails, naming the module, when a module will not load', async () => {
    const { host } = await fakeHost([{ bdf: GPU, driver: 'nvidia' }]);
    host.loadModule = vi.fn(async () => {
      throw new Error('modprobe: FATAL: Module vfio-pci not found');
    });

    await expect(bindGpusToVfio([GPU], host)).rejects.toThrow(
      'Failed to load the vfio-pci kernel module: modprobe: FATAL: Module vfio-pci not found',
    );
  });
});
