import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostUser } from '../hostUser.js';
import { prepareVmHost } from '../prepareVmHost.js';
import type { PrepareVmHostSystem } from '../PrepareVmHostSystem.js';

const GPU = '0000:01:00.0';
const KVM_GID = 108;

describe('prepareVmHost', () => {
  let root: string;
  let home: string;
  let user: HostUser;
  let system: PrepareVmHostSystem;
  let ran: string[];
  let chowned: Map<string, [number, number]>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-vm-host-'));
    home = path.join(root, 'home', 'matt');
    fs.mkdirSync(path.join(root, 'dev', 'vfio', 'devices'), { recursive: true });
    fs.mkdirSync(path.join(root, 'sys', 'devices', GPU), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(root, 'dev', 'vhost-vsock'), '');
    user = { name: 'matt', uid: 1000, gid: 1000, home, groups: ['matt', 'kvm'] };
    ran = [];
    chowned = new Map();
    system = {
      isRoot: true,
      lookupUser: vi.fn(() => user),
      lookupGroupId: vi.fn(() => KVM_GID),
      run: vi.fn((command: string, args: string[]) => {
        ran.push([command, ...args].join(' '));
      }),
      // Binding loads iommufd and the kernel makes the GPU's VFIO node.
      bindGpus: vi.fn(async (gpus: string[]) => {
        fs.writeFileSync(path.join(root, 'dev', 'iommu'), '');
        for (const gpu of gpus) {
          fs.mkdirSync(path.join(root, 'sys', 'devices', gpu, 'vfio-dev', 'vfio0'), {
            recursive: true,
          });
          fs.writeFileSync(path.join(root, 'dev', 'vfio', 'devices', 'vfio0'), '');
        }
      }),
      chown: vi.fn((file: string, uid: number, gid: number) => {
        chowned.set(file, [uid, gid]);
      }),
      pciRoot: path.join(root, 'sys'),
      vsockDevice: path.join(root, 'dev', 'vhost-vsock'),
      iommufdDevice: path.join(root, 'dev', 'iommu'),
      sevDevice: path.join(root, 'dev', 'sev'),
      vfioDevicesDir: path.join(root, 'dev', 'vfio', 'devices'),
      limitsFile: path.join(root, 'limits.conf'),
      findSudoCaller: () => 4242,
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const modeOf = (file: string) => fs.statSync(file).mode & 0o777;
  const ownerUid = (file: string) => fs.statSync(file).uid;

  it('binds the GPUs and gives the kvm group the devices QEMU opens', async () => {
    const done = await prepareVmHost(
      { user: 'matt', gpus: [GPU], configDir: '~/.nosana/' },
      system,
    );

    expect(system.bindGpus).toHaveBeenCalledWith([GPU]);
    expect(ran).toEqual([
      'modprobe vhost_vsock',
      'udevadm settle',
      'prlimit --pid 4242 --memlock=unlimited:unlimited',
    ]);
    for (const device of ['vhost-vsock', 'iommu', 'vfio/devices/vfio0']) {
      const file = path.join(root, 'dev', device);
      expect(chowned.get(file)).toEqual([ownerUid(file), KVM_GID]);
      expect(modeOf(file)).toBe(0o660);
    }
    expect(fs.readFileSync(system.limitsFile, 'utf8')).toContain(
      'matt soft memlock unlimited\nmatt hard memlock unlimited\n',
    );
    expect(done).toEqual([
      `Bound GPU ${GPU} to vfio-pci (until reboot)`,
      expect.stringContaining('Lifted matt'),
      'Lifted the locked-memory limit of the shell that ran sudo (pid 4242)',
      expect.stringContaining('Gave the kvm group'),
    ]);
  });

  it('gives the kvm group the SEV device on an SEV host, for --cvm nodes', async () => {
    fs.writeFileSync(system.sevDevice, '');
    await prepareVmHost({ user: 'matt', gpus: [], configDir: '~/.nosana/' }, system);
    expect([...chowned.keys()]).toEqual([system.vsockDevice, system.sevDevice]);
    expect(modeOf(system.sevDevice)).toBe(0o660);
  });

  it('lifts no shell’s limit when sudo did not run it', async () => {
    system.findSudoCaller = () => undefined;
    await prepareVmHost({ user: 'matt', gpus: [GPU], configDir: '~/.nosana/' }, system);
    expect(ran.some((command) => command.startsWith('prlimit'))).toBe(false);
  });

  it('adds the user to the kvm group when they are not in it', async () => {
    user.groups = ['matt'];
    const done = await prepareVmHost({ user: 'matt', gpus: [], configDir: '~/.nosana/' }, system);
    expect(ran[0]).toBe('usermod -aG kvm matt');
    expect(done[0]).toContain('Added matt to the kvm group');
  });

  it('touches no GPU, iommufd or memlock for a node without GPUs', async () => {
    await prepareVmHost({ user: 'matt', gpus: [], configDir: '~/.nosana/' }, system);
    expect(system.bindGpus).not.toHaveBeenCalled();
    expect(ran).toEqual(['modprobe vhost_vsock']);
    expect([...chowned.keys()]).toEqual([system.vsockDevice]);
    expect(fs.existsSync(system.limitsFile)).toBe(false);
  });

  it('gives the user the work root under their home, a root run’s leftovers and all', async () => {
    const image = path.join(home, '.nosana', 'vms', 'nosana-vm-images', 'img', 'golden.qcow2');
    fs.mkdirSync(path.dirname(image), { recursive: true });
    fs.writeFileSync(image, '');
    fs.symlinkSync('/etc/passwd', path.join(home, '.nosana', 'vms', 'link'));

    await prepareVmHost({ user: 'matt', gpus: [], configDir: '~/.nosana/' }, system);

    const vms = path.join(home, '.nosana', 'vms');
    for (const file of [vms, path.dirname(path.dirname(image)), path.dirname(image), image]) {
      expect(chowned.get(file)).toEqual([1000, 1000]);
    }
    // lchown: the link itself, never its target.
    expect(chowned.get(path.join(vms, 'link'))).toEqual([1000, 1000]);
    expect(chowned.has('/etc/passwd')).toBe(false);
  });

  it('refuses to run without root', async () => {
    system.isRoot = false;
    await expect(
      prepareVmHost({ user: 'matt', gpus: [GPU], configDir: '~/.nosana/' }, system),
    ).rejects.toThrow('vm-setup needs root: run it with sudo');
    expect(system.bindGpus).not.toHaveBeenCalled();
  });

  it('refuses to prepare the host for root', async () => {
    user.uid = 0;
    await expect(
      prepareVmHost({ user: 'root', gpus: [GPU], configDir: '~/.nosana/' }, system),
    ).rejects.toThrow('not root');
  });

  it('refuses a GPU the kernel made no VFIO node for', async () => {
    system.bindGpus = vi.fn(async () => {
      fs.writeFileSync(path.join(root, 'dev', 'iommu'), '');
    });
    await expect(
      prepareVmHost({ user: 'matt', gpus: [GPU], configDir: '~/.nosana/' }, system),
    ).rejects.toThrow('CONFIG_VFIO_DEVICE_CDEV');
  });
});
