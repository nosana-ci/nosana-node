import fs from 'fs/promises';
import type net from 'net';
import path from 'path';
import { PassThrough } from 'stream';
import { describe, expect, it } from 'vitest';

import { harness, qmpStub, spec, vmDirs } from './hypervisorHarness.js';
import type { QemuHypervisorConfig, QemuHypervisorSystem } from '../QemuHypervisorConfig.js';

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

  it('passes through an available VFIO GPU and releases it on destroy', async () => {
    const { host, bootOptions, hv } = await harness();
    const hypervisor = hv({ vfioGpus: ['0000:01:00.0'] });

    const first = await hypervisor.boot(spec, bootOptions());
    expect(host.qemus()[0].args.join(' ')).toContain('vfio-pci,host=0000:01:00.0');
    expect(first.record.gpus).toEqual(['0000:01:00.0']);

    await first.destroy();
    const second = await hypervisor.boot(spec, bootOptions());
    expect(second.record.gpus).toEqual(['0000:01:00.0']);
    await second.destroy();
  });

  it('passes through ALL pooled VFIO GPUs to a GPU VM', async () => {
    const { host, bootOptions, hv } = await harness();
    const inst = await hv({ vfioGpus: ['0000:06:00.0', '0000:07:00.0'] }).boot(spec, bootOptions());
    const joined = host.qemus()[0].args.join(' ');
    expect(joined).toContain('vfio-pci,host=0000:06:00.0');
    expect(joined).toContain('vfio-pci,host=0000:07:00.0');
    expect(inst.record.gpus).toEqual(['0000:06:00.0', '0000:07:00.0']);
    await inst.destroy();
  });

  it('boots OVMF for a GPU VM only', async () => {
    const { host, bootOptions, hv } = await harness({ uefiBios: '/usr/share/ovmf/OVMF.fd' });
    const gpuVm = await hv({ vfioGpus: ['0000:01:00.0'] }).boot(spec, bootOptions());
    const plainVm = await hv().boot(spec, bootOptions());
    expect(host.qemus()[0].args.join(' ')).toContain('-bios /usr/share/ovmf/OVMF.fd');
    expect(host.qemus()[1].args).not.toContain('-bios');
    await gpuVm.destroy();
    await plainVm.destroy();
  });

  describe('disk auto-sizing', () => {
    async function bootWith(
      config: Partial<QemuHypervisorConfig>,
      system: Partial<QemuHypervisorSystem>,
    ) {
      const { runCalls, bootOptions, hv } = await harness(config, system);
      const instance = await hv().boot(spec, bootOptions());
      await instance.destroy();
      return runCalls.find(([, args]) => args[0] === 'resize')?.[1];
    }

    it('grows the overlay to the auto-sized disk', async () => {
      // total 1,000,000 MiB: the 10% reserve (100,000) beats the 10 GiB floor.
      const resize = await bootWith(
        {},
        { freeSpace: async () => ({ freeMiB: 500_000, totalMiB: 1_000_000 }) },
      );
      expect(resize).toEqual(['resize', expect.stringMatching(/overlay\.qcow2$/), '400000M']);
    });

    it('leaves the overlay at base size when nothing is free to claim', async () => {
      const resize = await bootWith(
        {},
        { freeSpace: async () => ({ freeMiB: 5_000, totalMiB: 1_000_000 }) },
      );
      expect(resize).toBeUndefined();
    });

    it('sizes the disk to the node budget', async () => {
      const resize = await bootWith(
        { diskCapacityMiB: 100_000 },
        { freeSpace: async () => ({ freeMiB: 500_000, totalMiB: 1_000_000 }) },
      );
      expect(resize?.[2]).toBe('100000M');
    });

    it('boots on at base size when an auto-resize fails (qemu-img refuses shrink)', async () => {
      const resize = bootWith(
        {},
        {
          freeSpace: async () => ({ freeMiB: 500_000, totalMiB: 1_000_000 }),
          run: async (_command, args) => {
            if (args[0] === 'resize') throw new Error('Use the --shrink option');
          },
        },
      );
      await expect(resize).resolves.toBeUndefined();
    });
  });

  describe('NUMA pinning', () => {
    async function pinBoot(config: Partial<QemuHypervisorConfig>) {
      const { host, bootOptions, hv } = await harness(config);
      const instance = await hv().boot(spec, bootOptions());
      await instance.destroy();
      return host.qemus()[0];
    }

    it('pins cores+memory to the passed-through GPU’s NUMA node via numactl', async () => {
      const qemu = await pinBoot({
        vfioGpus: ['0000:01:00.0'],
        gpuNumaByBdf: { '0000:01:00.0': 1 },
      });
      expect(qemu.command).toBe('numactl');
      expect(qemu.args.slice(0, 2)).toEqual(['--cpunodebind=1', '--membind=1']);
      expect(qemu.args[2]).toContain('qemu-system'); // the wrapped qemu binary
      expect(qemu.args.join(' ')).toContain('vfio-pci,host=0000:01:00.0');
      expect(qemu.options.detached).toBe(true);
    });

    it('an explicit numaNode overrides the GPU’s node', async () => {
      const qemu = await pinBoot({
        vfioGpus: ['0000:01:00.0'],
        gpuNumaByBdf: { '0000:01:00.0': 1 },
        numaNode: 0,
      });
      expect(qemu.args.slice(0, 2)).toEqual(['--cpunodebind=0', '--membind=0']);
    });

    it('does not pin when there is no GPU node and no explicit node', async () => {
      const qemu = await pinBoot({});
      expect(qemu.command).toContain('qemu-system');
    });

    it('pins a GPU-less VM when an explicit numaNode is set', async () => {
      const qemu = await pinBoot({ numaNode: 1 });
      expect(qemu.command).toBe('numactl');
      expect(qemu.args.slice(0, 2)).toEqual(['--cpunodebind=1', '--membind=1']);
    });
  });
});
