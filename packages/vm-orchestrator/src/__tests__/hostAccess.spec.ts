import fs from 'fs/promises';
import path from 'path';
import { beforeEach, describe, expect, it } from 'vitest';

import { findVmHostAccessProblems } from '../hostAccess/index.js';
import type { VmHostAccess } from '../hostAccess/VmHostAccess.js';
import type { VmSpec } from '../VmSpec.js';
import { tempRoot } from './hypervisorHarness.js';

const GPU = '0000:01:00.0';
const GPU_AUDIO = '0000:01:00.1';
const GIB = 1024 * 1024 * 1024;

const cpuSpec: VmSpec = { vcpus: 4, memoryMiB: 8192, gpus: [] };
const gpuSpec: VmSpec = { ...cpuSpec, gpus: [GPU] };
const confidentialSpec: VmSpec = { ...cpuSpec, confidential: true };

/**
 * A fake host: a sysfs PCI root with the GPU's slot, /dev nodes as files, a work root, and a
 * user who may access every path but those in `denied`.
 */
async function fakeHost() {
  const root = await tempRoot('host-access-');
  const pciRoot = path.join(root, 'sys');
  const dev = path.join(root, 'dev');
  const workRoot = path.join(root, 'vms');
  const denied = new Set<string>();
  let memlock: number | undefined = Infinity;
  await fs.mkdir(path.join(dev, 'vfio', 'devices'), { recursive: true });
  await fs.mkdir(workRoot);
  for (const node of ['kvm', 'vhost-vsock', 'iommu', 'sev']) {
    await fs.writeFile(path.join(dev, node), '');
  }

  const host: VmHostAccess = {
    isRoot: false,
    pciRoot,
    kvmDevice: path.join(dev, 'kvm'),
    vsockDevice: path.join(dev, 'vhost-vsock'),
    iommufdDevice: path.join(dev, 'iommu'),
    sevDevice: path.join(dev, 'sev'),
    vfioDevicesDir: path.join(dev, 'vfio', 'devices'),
    canAccess: (file) => !denied.has(file),
    memlockLimitBytes: () => memlock,
  };
  /** Adds a PCI device, bound to `driver`; on vfio-pci it gets the VFIO node `vfioN`. */
  const addDevice = async (bdf: string, driver?: string, vfioNode?: string) => {
    const dir = path.join(pciRoot, 'devices', bdf);
    await fs.mkdir(dir, { recursive: true });
    if (driver) {
      await fs.mkdir(path.join(pciRoot, 'drivers', driver), {
        recursive: true,
      });
      await fs.symlink(`../../drivers/${driver}`, path.join(dir, 'driver'));
    }
    if (vfioNode) {
      await fs.mkdir(path.join(dir, 'vfio-dev', vfioNode), { recursive: true });
      await fs.writeFile(path.join(host.vfioDevicesDir, vfioNode), '');
    }
  };
  return {
    host,
    dev,
    workRoot,
    denied,
    addDevice,
    setMemlock: (bytes: number | undefined) => {
      memlock = bytes;
    },
  };
}

describe('findVmHostAccessProblems', () => {
  let h: Awaited<ReturnType<typeof fakeHost>>;
  const problems = (spec: VmSpec) => findVmHostAccessProblems(spec, h.workRoot, h.host);

  beforeEach(async () => {
    h = await fakeHost();
  });

  it('finds none for a user who can open the devices and owns the work root', () => {
    expect(problems(cpuSpec)).toEqual([]);
  });

  it('finds none for a user with GPUs already on vfio-pci, their nodes open to it', async () => {
    await h.addDevice(GPU, 'vfio-pci', 'vfio0');
    await h.addDevice(GPU_AUDIO, 'vfio-pci', 'vfio1');
    expect(problems(gpuSpec)).toEqual([]);
  });

  it('names /dev/kvm and /dev/vhost-vsock the user cannot open', () => {
    h.denied.add(h.host.kvmDevice).add(h.host.vsockDevice);
    expect(problems(cpuSpec)).toEqual([
      expect.stringContaining(`cannot open ${h.host.kvmDevice}: add this user to the kvm group`),
      expect.stringContaining(`cannot open ${h.host.vsockDevice}`),
    ]);
  });

  it('finds none for a confidential VM whose user can open /dev/sev', () => {
    expect(problems(confidentialSpec)).toEqual([]);
  });

  it('names /dev/sev closed to the user of a confidential VM, and not of a plain one', () => {
    h.denied.add(h.host.sevDevice);
    expect(problems(confidentialSpec)).toEqual([
      expect.stringContaining(`cannot open ${h.host.sevDevice}`),
    ]);
    expect(problems(cpuSpec)).toEqual([]);
  });

  it('names a missing /dev/sev for a confidential VM', async () => {
    await fs.rm(h.host.sevDevice);
    expect(problems(confidentialSpec)).toEqual([
      expect.stringContaining('load kvm_amd with SEV-SNP enabled'),
    ]);
  });

  it('names a missing /dev/vhost-vsock', async () => {
    await fs.rm(h.host.vsockDevice);
    expect(problems(cpuSpec)).toEqual([expect.stringContaining('load the vhost_vsock')]);
  });

  it('refuses a user a GPU not on vfio-pci, naming each function’s driver', async () => {
    await h.addDevice(GPU, 'nvidia');
    await h.addDevice(GPU_AUDIO, 'vfio-pci', 'vfio1');
    await h.addDevice('0000:02:00.0', 'nvidia');
    expect(problems(gpuSpec)).toEqual([
      `GPU ${GPU} is not on vfio-pci (${GPU} on nvidia), and binding it needs root: bind it ` +
        'to vfio-pci beforehand',
    ]);
  });

  it('leaves the binding to root, which does it at boot', async () => {
    await h.addDevice(GPU, 'nvidia');
    await fs.rm(h.host.iommufdDevice);
    h.setMemlock(0);
    expect(findVmHostAccessProblems(gpuSpec, h.workRoot, { ...h.host, isRoot: true })).toEqual([]);
  });

  it('names a VFIO node the user cannot open', async () => {
    await h.addDevice(GPU, 'vfio-pci', 'vfio0');
    h.denied.add(path.join(h.host.vfioDevicesDir, 'vfio0'));
    expect(problems(gpuSpec)).toEqual([
      expect.stringContaining(`cannot open ${h.host.vfioDevicesDir}/vfio0 (GPU ${GPU})`),
    ]);
  });

  it('names a GPU on vfio-pci with no VFIO node, a kernel without VFIO cdev', async () => {
    await h.addDevice(GPU, 'vfio-pci');
    expect(problems(gpuSpec)).toEqual([expect.stringContaining('CONFIG_VFIO_DEVICE_CDEV')]);
  });

  it('names /dev/iommu missing or closed to the user', async () => {
    await h.addDevice(GPU, 'vfio-pci', 'vfio0');
    h.denied.add(h.host.iommufdDevice);
    expect(problems(gpuSpec)).toEqual([
      expect.stringContaining(`cannot open ${h.host.iommufdDevice}`),
    ]);
    await fs.rm(h.host.iommufdDevice);
    expect(problems(gpuSpec)).toEqual([expect.stringContaining('modprobe iommufd')]);
  });

  it('names a locked-memory limit below the GPU VM’s RAM', async () => {
    await h.addDevice(GPU, 'vfio-pci', 'vfio0');
    h.setMemlock(4 * GIB);
    expect(problems(gpuSpec)).toEqual([
      expect.stringContaining("locked-memory limit (4096 MiB) is below the VM's 8192 MiB"),
    ]);
    h.setMemlock(8 * GIB);
    expect(problems(gpuSpec)).toEqual([]);
  });

  it('ignores the locked-memory limit of a VM without GPUs', () => {
    h.setMemlock(0);
    expect(problems(cpuSpec)).toEqual([]);
  });

  it('names the work root dirs another user left, and only those', async () => {
    const imageDir = path.join(h.workRoot, 'nosana-vm-images', 'https___old.qcow2');
    await fs.mkdir(imageDir, { recursive: true });
    await fs.mkdir(path.join(h.workRoot, 'nosana-vm-images', 'https___new.qcow2'));
    h.denied.add(path.join(h.workRoot, 'nosana-vm-images')).add(imageDir);
    expect(problems(cpuSpec)).toEqual([
      `cannot write ${h.workRoot}/nosana-vm-images, ${imageDir}, left by a run as another ` +
        `user: chown ${h.workRoot} to this user`,
    ]);
  });
});
