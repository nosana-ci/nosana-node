import fs from 'fs/promises';
import type net from 'net';
import path from 'path';
import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';

import { gpuSpec, harness, qmpStub, spec, vmDirs } from './hypervisorHarness.js';
import type { QemuHypervisorSystem } from '../QemuHypervisorConfig.js';
import type { VmSpec } from '../VmSpec.js';

describe('QemuHypervisor.boot', () => {
  it('creates an overlay and the seed ISO, spawns QEMU and the bridge detached, and returns its record', async () => {
    const { host, runCalls, workRoot, cidLockDir, imagePath, bootOptions, hv } = await harness();
    const qmp = qmpStub();
    const instance = await hv({}, { connectQmp: async () => qmp }).boot(spec, bootOptions());
    const { record } = instance;

    // overlay created backed by the base image
    const create = runCalls.find(([c, a]) => c === 'qemu-img' && a[0] === 'create');
    expect(create?.[1]).toEqual([
      'create',
      '-f',
      'qcow2',
      '-F',
      'qcow2',
      '-b',
      imagePath,
      path.join(record.workdir, 'overlay.qcow2'),
    ]);
    expect(runCalls.some(([c]) => c === 'genisoimage')).toBe(true);

    // QEMU and the bridge: detached, own session, output to files, unref'd
    const [qemu] = host.qemus();
    const [bridge] = host.bridges();
    expect(host.spawns).toHaveLength(2);
    for (const { options, child } of [qemu, bridge]) {
      expect(options.detached).toBe(true);
      expect(options.stdio).toEqual(['ignore', expect.any(Number), expect.any(Number)]);
      expect(child.unref).toHaveBeenCalled();
    }
    expect(qemu.command).toBe('qemu-system-x86_64');
    expect(qemu.args).toContain('-qmp');
    expect(qemu.args.join(' ')).toContain('vhost-vsock-pci,guest-cid=3');
    expect(qemu.args.join(' ')).toContain('hostfwd=tcp:127.0.0.1:50000-:8080');
    expect(bridge.args).toEqual([
      'VSOCK-LISTEN:9503,reuseaddr,fork',
      'UNIX-CONNECT:/root/.nosana/jobs/Job111/host.sock',
    ]);
    expect(await fs.readdir(record.workdir)).toEqual(
      expect.arrayContaining(['bridge.log', 'qemu.log', 'user-data', 'meta-data']),
    );

    // the record: plain data, everything a later process needs to attach
    expect(record).toEqual({
      workdir: expect.stringMatching(new RegExp(`^${workRoot}/nosana-vm-`)),
      qemuPid: qemu.child.pid,
      bridgePid: bridge.child.pid,
      cid: 3,
      apiHostPort: 50000,
      hostSocket: '/root/.nosana/jobs/Job111/host.sock',
      gpus: [],
    });
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
    // the CID lock is QEMU's, not this process's
    expect(JSON.parse(await fs.readFile(path.join(cidLockDir, '3'), 'utf8'))).toEqual({
      pid: qemu.child.pid,
    });

    await instance.shutdown();
    expect(qmp.execute).toHaveBeenCalledWith('system_powerdown');

    await instance.destroy();
    expect(host.killPid).toHaveBeenCalledWith(-bridge.child.pid, 'SIGKILL');
    expect(host.killPid).toHaveBeenCalledWith(qemu.child.pid, 'SIGKILL');
    expect(qmp.close).toHaveBeenCalled();
    expect(await vmDirs(workRoot)).toEqual([]);
    expect(await fs.readdir(cidLockDir)).toEqual([]);
  });

  it('writes the job dir into the cloud-init seed, with the host vsock port', async () => {
    const { workRoot, bootOptions, hv } = await harness();
    const instance = await hv().boot(
      spec,
      bootOptions({
        cloudInit: {
          seed: '{"version":1}',
          env: { JOB_ADDRESS: 'Job111', GPU_POWER_LIMIT: '250' },
        },
      }),
    );
    const [dir] = await vmDirs(workRoot);
    const userData = await fs.readFile(path.join(workRoot, dir, 'user-data'), 'utf8');
    const contents = [...userData.matchAll(/content: (\S+)/g)].map(([, b64]) =>
      Buffer.from(b64, 'base64').toString('utf8'),
    );
    expect(contents).toEqual([
      '{"version":1}',
      'JOB_ADDRESS=Job111\nGPU_POWER_LIMIT=250\nHOST_VSOCK_PORT=9503\n',
    ]);
    await instance.destroy();
  });

  it('streams the serial console to console.log in the work dir', async () => {
    const { bootOptions, hv } = await harness();
    const serial = new PassThrough();
    const instance = await hv(
      {},
      { connectSerial: async () => serial as unknown as net.Socket },
    ).boot(spec, bootOptions());
    serial.write('cloud-init finished\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await fs.readFile(path.join(instance.record.workdir, 'console.log'), 'utf8')).toBe(
      'cloud-init finished\n',
    );
    await instance.destroy();
  });

  it('waitForExit resolves with the exit code of a QEMU it spawned', async () => {
    const { host, bootOptions, hv } = await harness();
    const instance = await hv().boot(spec, bootOptions());
    const exit = instance.waitForExit();
    host.exit(instance.record.qemuPid, 0);
    await expect(exit).resolves.toBe(0);
    await instance.destroy();
  });

  it('holds the base image lock while creating the overlay', async () => {
    const { imagePath, bootOptions, hv } = await harness();
    const locked: boolean[] = [];
    const run: QemuHypervisorSystem['run'] = async (_command, args) => {
      if (args[0] === 'create') {
        locked.push(
          await fs.stat(`${imagePath}.lock`).then(
            () => true,
            () => false,
          ),
        );
      }
    };
    const instance = await hv({}, { run }).boot(spec, bootOptions());
    expect(locked).toEqual([true]);
    await expect(fs.stat(`${imagePath}.lock`)).rejects.toThrow();
    await instance.destroy();
  });

  it('boots a local image whose lock cannot be written', async () => {
    const { runCalls, bootOptions, hv } = await harness();
    const instance = await hv().boot(
      spec,
      bootOptions({ imagePath: '/nonexistent-dir/base.qcow2' }),
    );
    expect(runCalls.find(([, a]) => a[0] === 'create')?.[1]).toContain(
      '/nonexistent-dir/base.qcow2',
    );
    await instance.destroy();
  });

  it('passes through the spec’s VFIO GPU and releases it on destroy', async () => {
    const { host, bootOptions, hv } = await harness();
    const hypervisor = hv();
    const gpuVm = gpuSpec(['0000:01:00.0']);

    const first = await hypervisor.boot(gpuVm, bootOptions());
    expect(host.qemus()[0].args.join(' ')).toContain('vfio-pci,host=0000:01:00.0');
    expect(first.record.gpus).toEqual(['0000:01:00.0']);

    await first.destroy();
    const second = await hypervisor.boot(gpuVm, bootOptions());
    expect(second.record.gpus).toEqual(['0000:01:00.0']);
    await second.destroy();
  });

  it('passes through every GPU the spec names', async () => {
    const { host, bootOptions, hv } = await harness();
    const inst = await hv().boot(gpuSpec(['0000:06:00.0', '0000:07:00.0']), bootOptions());
    const joined = host.qemus()[0].args.join(' ');
    expect(joined).toContain('vfio-pci,host=0000:06:00.0');
    expect(joined).toContain('vfio-pci,host=0000:07:00.0');
    expect(inst.record.gpus).toEqual(['0000:06:00.0', '0000:07:00.0']);
    await inst.destroy();
  });

  it('moves the spec’s GPUs to vfio-pci before QEMU starts', async () => {
    const { host, bootOptions, hv } = await harness();
    const bindGpusToVfio = vi.fn(async () => {
      expect(host.spawns).toHaveLength(0);
    });
    const inst = await hv({}, { bindGpusToVfio }).boot(gpuSpec(['0000:01:00.0']), bootOptions());
    expect(bindGpusToVfio).toHaveBeenCalledWith(['0000:01:00.0']);
    await inst.destroy();
  });

  it('fails the boot and frees the GPU when it cannot be moved to vfio-pci', async () => {
    const { host, bootOptions, hv } = await harness();
    const bindGpusToVfio = vi
      .fn<QemuHypervisorSystem['bindGpusToVfio']>()
      .mockRejectedValueOnce(new Error('GPU 0000:01:00.0 is in use by 812 (Xorg)'))
      .mockResolvedValue();
    const hypervisor = hv({}, { bindGpusToVfio });
    const gpuVm = gpuSpec(['0000:01:00.0']);

    await expect(hypervisor.boot(gpuVm, bootOptions())).rejects.toThrow('in use by 812 (Xorg)');
    expect(host.spawns).toHaveLength(0);
    const retried = await hypervisor.boot(gpuVm, bootOptions());
    expect(retried.record.gpus).toEqual(['0000:01:00.0']);
    await retried.destroy();
  });

  it('boots GPU VMs side by side when their GPUs differ', async () => {
    const { bootOptions, hv } = await harness();
    const hypervisor = hv();
    const a = await hypervisor.boot(gpuSpec(['0000:06:00.0']), bootOptions());
    const b = await hypervisor.boot(gpuSpec(['0000:07:00.0']), bootOptions());
    expect(b.record.gpus).toEqual(['0000:07:00.0']);
    await a.destroy();
    await b.destroy();
  });

  describe('UEFI firmware', () => {
    it('is discovered once, and booted by a GPU VM only', async () => {
      const discoverUefiBios = vi.fn(() => '/usr/share/ovmf/OVMF.fd');
      const { host, bootOptions, hv } = await harness({}, { discoverUefiBios });
      const hypervisor = hv();
      const gpuVm = await hypervisor.boot(gpuSpec(['0000:01:00.0']), bootOptions());
      const plainVm = await hypervisor.boot(spec, bootOptions());
      expect(discoverUefiBios).toHaveBeenCalledTimes(1);
      expect(host.qemus()[0].args.join(' ')).toContain('-bios /usr/share/ovmf/OVMF.fd');
      expect(host.qemus()[1].args).not.toContain('-bios');
      await gpuVm.destroy();
      await plainVm.destroy();
    });

    it('leaves a GPU VM on the default firmware when none is found', async () => {
      const { host, bootOptions, hv } = await harness();
      const gpuVm = await hv().boot(gpuSpec(['0000:01:00.0']), bootOptions());
      expect(host.qemus()[0].args).not.toContain('-bios');
      await gpuVm.destroy();
    });
  });

  describe('disk auto-sizing', () => {
    async function bootWith(system: Partial<QemuHypervisorSystem>, vmSpec: VmSpec = spec) {
      const { runCalls, bootOptions, hv } = await harness({}, system);
      const instance = await hv().boot(vmSpec, bootOptions());
      await instance.destroy();
      return runCalls.find(([, args]) => args[0] === 'resize')?.[1];
    }
    const roomy = { freeSpace: async () => ({ freeMiB: 500_000, totalMiB: 1_000_000 }) };

    it('grows an unsized disk to the free space less the reserve', async () => {
      // total 1,000,000 MiB: the 10% reserve (100,000) beats the 10 GiB floor.
      const resize = await bootWith(roomy);
      expect(resize).toEqual(['resize', expect.stringMatching(/overlay\.qcow2$/), '400000M']);
    });

    it('leaves the overlay at base size when nothing is free to claim', async () => {
      const resize = await bootWith({
        freeSpace: async () => ({ freeMiB: 5_000, totalMiB: 1_000_000 }),
      });
      expect(resize).toBeUndefined();
    });

    it('sizes the disk to the spec’s diskMiB', async () => {
      const resize = await bootWith(roomy, { ...spec, diskMiB: 100_000 });
      expect(resize?.[2]).toBe('100000M');
    });

    it('caps the spec’s diskMiB at the space free', async () => {
      const resize = await bootWith(roomy, { ...spec, diskMiB: 800_000 });
      expect(resize?.[2]).toBe('500000M');
    });

    it('boots on at base size when an auto-resize fails (qemu-img refuses shrink)', async () => {
      const resize = bootWith({
        ...roomy,
        run: async (_command, args) => {
          if (args[0] === 'resize') throw new Error('Use the --shrink option');
        },
      });
      await expect(resize).resolves.toBeUndefined();
    });
  });

  describe('NUMA pinning', () => {
    async function pinBoot(vmSpec: VmSpec, readPciNumaNode: (bdf: string) => number | undefined) {
      const { host, bootOptions, hv } = await harness({}, { readPciNumaNode });
      const instance = await hv().boot(vmSpec, bootOptions());
      await instance.destroy();
      return host.qemus()[0];
    }

    it('pins cores+memory via numactl when all GPUs share one NUMA node', async () => {
      const readPciNumaNode = vi.fn(() => 1);
      const qemu = await pinBoot(gpuSpec(['0000:84:00.0', '0000:85:00.0']), readPciNumaNode);
      expect(readPciNumaNode).toHaveBeenCalledWith('0000:84:00.0');
      expect(readPciNumaNode).toHaveBeenCalledWith('0000:85:00.0');
      expect(qemu.command).toBe('numactl');
      expect(qemu.args.slice(0, 2)).toEqual(['--cpunodebind=1', '--membind=1']);
      expect(qemu.args[2]).toContain('qemu-system'); // the wrapped qemu binary
      expect(qemu.args.join(' ')).toContain('vfio-pci,host=0000:84:00.0');
      expect(qemu.options.detached).toBe(true);
    });

    it('interleaves memory across all spanned NUMA nodes when GPUs span sockets', async () => {
      const readPciNumaNode = vi.fn((bdf: string) => (bdf === '0000:01:00.0' ? 1 : 0));
      const qemu = await pinBoot(gpuSpec(['0000:01:00.0', '0000:81:00.0']), readPciNumaNode);
      expect(readPciNumaNode).toHaveBeenCalledWith('0000:01:00.0');
      expect(readPciNumaNode).toHaveBeenCalledWith('0000:81:00.0');
      expect(qemu.command).toBe('numactl');
      expect(qemu.args.slice(0, 2)).toEqual(['--cpunodebind=0,1', '--interleave=0,1']);
      expect(qemu.args[2]).toContain('qemu-system');
      expect(qemu.args.join(' ')).toContain('vfio-pci,host=0000:01:00.0');
      expect(qemu.options.detached).toBe(true);
    });

    it('pins to the known NUMA node when some GPUs report no NUMA node', async () => {
      const readPciNumaNode = vi.fn((bdf: string) => (bdf === '0000:81:00.0' ? 1 : undefined));
      const qemu = await pinBoot(gpuSpec(['0000:01:00.0', '0000:81:00.0']), readPciNumaNode);
      expect(qemu.command).toBe('numactl');
      expect(qemu.args.slice(0, 2)).toEqual(['--cpunodebind=1', '--membind=1']);
    });

    it('does not pin when no GPU has a NUMA node (single-node host)', async () => {
      const qemu = await pinBoot(gpuSpec(['0000:01:00.0']), () => undefined);
      expect(qemu.command).toContain('qemu-system');
    });

    it('does not pin, nor read NUMA, for a VM without GPUs', async () => {
      const readPciNumaNode = vi.fn(() => 1);
      const qemu = await pinBoot(spec, readPciNumaNode);
      expect(qemu.command).toContain('qemu-system');
      expect(readPciNumaNode).not.toHaveBeenCalled();
    });
  });
});
