import { afterAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { SpawnOptions } from 'child_process';
import { writeSync } from 'fs';
import { PassThrough } from 'stream';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

import {
  QemuHypervisor,
  VmNotRunningError,
  removeWorkDir,
  type BootOptions,
  type QemuHypervisorOptions,
} from '../QemuHypervisor.js';
import { resolveVmSpec } from '../VmSpec.js';

/**
 * The host's processes as the hypervisor sees them through its seams: spawn,
 * liveness, command line, kill. A killed process exits asynchronously, like a
 * real one; a `stubborn` one is only reaped when the test says so.
 */
class FakeHost {
  private nextPid = 1000;
  readonly procs = new Map<number, { cmd: string; child: any; stubborn?: boolean }>();
  readonly spawns: Array<{ command: string; args: string[]; options: SpawnOptions; child: any }> = [];
  /** Called for each spawn, to make a process fail the way the test needs. */
  onSpawn?: (command: string, args: string[], options: any, child: any) => void;

  spawn = (command: string, args: string[], options: any) => {
    const child: any = new EventEmitter();
    child.pid = this.nextPid++;
    child.exitCode = null;
    child.signalCode = null;
    child.unref = vi.fn();
    this.procs.set(child.pid, { cmd: [command, ...args].join(' '), child });
    this.spawns.push({ command, args, options, child });
    this.onSpawn?.(command, args, options, child);
    return child;
  };

  exit(pid: number, code: number | null, signal: string | null = null): void {
    const proc = this.procs.get(pid);
    if (!proc) return;
    this.procs.delete(pid);
    proc.child.exitCode = code;
    proc.child.signalCode = signal;
    proc.child.emit('exit', code, signal);
  }

  isPidAlive = (pid: number) => pid === process.pid || this.procs.has(pid);
  pidCommand = async (pid: number) => this.procs.get(pid)?.cmd;
  killPid = vi.fn((pid: number, _signal: NodeJS.Signals) => {
    const proc = this.procs.get(Math.abs(pid));
    if (!proc) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    if (!proc.stubborn) setImmediate(() => this.exit(Math.abs(pid), null, 'SIGKILL'));
  });

  qemus() {
    return this.spawns.filter(({ command, args }) =>
      [command, ...args].some((a) => a.includes('qemu-system')),
    );
  }
  bridges() {
    return this.spawns.filter(({ command }) => command === 'socat');
  }
}

const qmpStub = () =>
  Object.assign(new EventEmitter(), {
    execute: vi.fn().mockResolvedValue({}),
    close: vi.fn(),
  }) as any;

const delayed = <T>(make: () => T, ms = 25) => async () => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  return make();
};

/** Make a spawned process write `output` to its log and exit with `code`. */
function failWith(options: any, child: any, host: FakeHost, output: string, code = 1) {
  writeSync(options.stdio[1], output);
  setImmediate(() => host.exit(child.pid, code));
}

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
});

async function harness(overrides: QemuHypervisorOptions = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qemu-hv-'));
  roots.push(root);
  const workRoot = path.join(root, 'work');
  const cidLockDir = path.join(root, 'cids');
  await fs.mkdir(workRoot);
  const imagePath = path.join(root, 'golden-vm.qcow2');
  const host = new FakeHost();
  const runCalls: Array<[string, string[]]> = [];
  let nextPort = 50000;
  const options: QemuHypervisorOptions = {
    run: async (c, a) => {
      runCalls.push([c, a]);
    },
    spawn: host.spawn,
    connectQmp: async () => qmpStub(),
    connectSerial: async () => new PassThrough() as any,
    allocatePort: async () => nextPort++,
    freeSpace: async () => ({ freeMiB: 0, totalMiB: 0 }), // no auto disk resize
    accel: 'tcg',
    workRoot,
    cidLockDir,
    isPidAlive: host.isPidAlive,
    pidCommand: host.pidCommand,
    killPid: host.killPid,
    ...overrides,
  };
  const bootOptions = (extra: Partial<BootOptions> = {}): BootOptions => ({
    imagePath,
    hostSocket: '/root/.nosana/jobs/Job111/host.sock',
    cloudInit: {
      seed: '{"version":1}',
      env: { JOB_ADDRESS: 'Job111', JOB_KIND: 'onchain' },
      jobRuntimeImage: 'nosana/job-runtime:1.2.3',
    },
    ...extra,
  });
  return {
    host,
    runCalls,
    workRoot,
    cidLockDir,
    imagePath,
    bootOptions,
    hv: (more: QemuHypervisorOptions = {}) =>
      new QemuHypervisor({ ...options, ...more }),
  };
}

const vmDirs = async (workRoot: string) =>
  (await fs.readdir(workRoot)).filter((n) => n.startsWith('nosana-vm-'));

describe('QemuHypervisor.boot', () => {
  it('creates an overlay and the seed ISO, spawns QEMU and the bridge detached, and returns its record', async () => {
    const { host, runCalls, workRoot, cidLockDir, imagePath, bootOptions, hv } =
      await harness();
    const qmp = qmpStub();
    const instance = await hv({ connectQmp: async () => qmp }).boot(
      resolveVmSpec({ disk: '10G' }),
      bootOptions(),
    );
    const { record } = instance;

    // overlay created backed by the base image, then resized to the disk size
    const create = runCalls.find(([c, a]) => c === 'qemu-img' && a[0] === 'create');
    expect(create?.[1]).toEqual([
      'create', '-f', 'qcow2', '-F', 'qcow2', '-b', imagePath,
      path.join(record.workdir, 'overlay.qcow2'),
    ]);
    expect(runCalls.some(([, a]) => a[0] === 'resize' && a[2] === '10240M')).toBe(true);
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
      hostPort: 9503,
      apiHostPort: 50000,
      ports: [{ hostPort: 50000, guestPort: 8080 }],
      imagePath,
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
      resolveVmSpec(),
      bootOptions({
        cloudInit: {
          seed: '{"version":1}',
          env: { JOB_ADDRESS: 'Job111' },
          jobRuntimeImage: 'nosana/job-runtime:1.2.3',
          gpuPowerLimit: 250,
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
      'JOB_ADDRESS=Job111\nJOB_RUNTIME_IMAGE=nosana/job-runtime:1.2.3\nHOST_VSOCK_PORT=9503\nGPU_POWER_LIMIT=250\n',
    ]);
    await instance.destroy();
  });

  it('streams the serial console to console.log in the work dir', async () => {
    const { bootOptions, hv } = await harness();
    const serial = new PassThrough();
    const instance = await hv({ connectSerial: async () => serial as any }).boot(
      resolveVmSpec(),
      bootOptions(),
    );
    serial.write('cloud-init finished\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      await fs.readFile(path.join(instance.record.workdir, 'console.log'), 'utf8'),
    ).toBe('cloud-init finished\n');
    await instance.destroy();
  });

  it('waitForExit resolves with the exit code of a QEMU it spawned', async () => {
    const { host, bootOptions, hv } = await harness();
    const instance = await hv().boot(resolveVmSpec(), bootOptions());
    const exit = instance.waitForExit();
    host.exit(instance.record.qemuPid, 0);
    await expect(exit).resolves.toBe(0);
    await instance.destroy();
  });

  it('forwards exposed guest ports besides the job API', async () => {
    const { host, bootOptions, hv } = await harness();
    const instance = await hv().boot(
      resolveVmSpec({ expose: [80, 8080, 443] }),
      bootOptions(),
    );
    const netdev = host.qemus()[0].args[host.qemus()[0].args.indexOf('-netdev') + 1];
    expect(netdev).toContain('hostfwd=tcp:127.0.0.1:50000-:8080');
    expect(netdev).toContain('hostfwd=tcp:127.0.0.1:50001-:80');
    expect(netdev).toContain('hostfwd=tcp:127.0.0.1:50002-:443');
    expect(instance.record.ports).toEqual([
      { hostPort: 50000, guestPort: 8080 },
      { hostPort: 50001, guestPort: 80 },
      { hostPort: 50002, guestPort: 443 },
    ]);
    expect(instance.record.apiHostPort).toBe(50000);
    await instance.destroy();
  });

  it('holds the base image lock while creating the overlay', async () => {
    const { imagePath, bootOptions, hv } = await harness();
    const locked: boolean[] = [];
    const instance = await hv({
      run: async (c, a) => {
        if (a[0] === 'create') {
          locked.push(await fs.stat(`${imagePath}.lock`).then(() => true, () => false));
        }
      },
    }).boot(resolveVmSpec(), bootOptions());
    expect(locked).toEqual([true]);
    await expect(fs.stat(`${imagePath}.lock`)).rejects.toThrow();
    await instance.destroy();
  });

  it('boots a local image whose lock cannot be written', async () => {
    const { runCalls, bootOptions, hv } = await harness();
    const instance = await hv().boot(
      resolveVmSpec(),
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

    const first = await hypervisor.boot(resolveVmSpec({ gpu: true }), bootOptions());
    expect(host.qemus()[0].args.join(' ')).toContain('vfio-pci,host=0000:01:00.0');
    expect(first.record.gpus).toEqual(['0000:01:00.0']);

    await first.destroy();
    const second = await hypervisor.boot(resolveVmSpec({ gpu: true }), bootOptions());
    expect(second.record.gpus).toEqual(['0000:01:00.0']);
    await second.destroy();
  });

  it('passes through ALL pooled VFIO GPUs to a GPU VM', async () => {
    const { host, bootOptions, hv } = await harness();
    const inst = await hv({ vfioGpus: ['0000:06:00.0', '0000:07:00.0'] }).boot(
      resolveVmSpec({ gpu: true }),
      bootOptions(),
    );
    const joined = host.qemus()[0].args.join(' ');
    expect(joined).toContain('vfio-pci,host=0000:06:00.0');
    expect(joined).toContain('vfio-pci,host=0000:07:00.0');
    expect(inst.record.gpus).toEqual(['0000:06:00.0', '0000:07:00.0']);
    await inst.destroy();
  });

  it('throws when a GPU is requested but none are available', async () => {
    const { host, bootOptions, hv } = await harness();
    await expect(
      hv().boot(resolveVmSpec({ gpu: true }), bootOptions()),
    ).rejects.toThrow(/none are available for VFIO passthrough/);
    expect(host.spawns).toHaveLength(0);
  });

  it('boots OVMF for a GPU VM only', async () => {
    const { host, bootOptions, hv } = await harness();
    const hypervisor = hv({ vfioGpus: ['0000:01:00.0'], uefiBios: '/usr/share/ovmf/OVMF.fd' });
    const gpuVm = await hypervisor.boot(resolveVmSpec({ gpu: true }), bootOptions());
    const plainVm = await hypervisor.boot(resolveVmSpec(), bootOptions());
    expect(host.qemus()[0].args.join(' ')).toContain('-bios /usr/share/ovmf/OVMF.fd');
    expect(host.qemus()[1].args).not.toContain('-bios');
    await gpuVm.destroy();
    await plainVm.destroy();
  });
});

describe('QemuHypervisor host-global vsock allocation', () => {
  it('allocates distinct CIDs and host ports across hypervisors sharing the registry', async () => {
    // Two hypervisor instances stand in for two co-tenant node processes: only
    // the lock directory is shared, exactly like separate processes on a host.
    const { host, cidLockDir, bootOptions, hv } = await harness();
    const a = await hv().boot(resolveVmSpec(), bootOptions());
    const b = await hv().boot(resolveVmSpec(), bootOptions());

    expect([a.record.cid, b.record.cid]).toEqual([3, 4]);
    expect([a.record.hostPort, b.record.hostPort]).toEqual([9503, 9504]);
    expect(host.qemus()[1].args.join(' ')).toContain('vhost-vsock-pci,guest-cid=4');
    expect(host.bridges()[1].args[0]).toBe('VSOCK-LISTEN:9504,reuseaddr,fork');

    expect((await fs.readdir(cidLockDir)).sort()).toEqual(['3', '4']);
    await a.destroy();
    await b.destroy();
    expect(await fs.readdir(cidLockDir)).toEqual([]);
  });

  it('frees a VM’s CID for anyone once its QEMU is gone, even if no node destroys it', async () => {
    const { host, bootOptions, hv } = await harness();
    const a = await hv().boot(resolveVmSpec(), bootOptions());
    // The node that booted it died; the VM then exited on its own.
    host.exit(a.record.qemuPid, 0);
    const b = await hv().boot(resolveVmSpec(), bootOptions());
    expect(b.record.cid).toBe(3);
    await b.destroy();
  });

  it('retries with a fresh CID when the kernel reports the guest CID taken', async () => {
    const { host, cidLockDir, bootOptions, hv } = await harness();
    let qemuSpawns = 0;
    host.onSpawn = (command, _args, options, child) => {
      if (command.includes('qemu-system') && ++qemuSpawns === 1) {
        failWith(
          options,
          child,
          host,
          'qemu-system-x86_64: -device vhost-vsock-pci,guest-cid=3: unable to set guest cid: Address already in use\n',
        );
      }
    };
    const instance = await hv({
      connectQmp: delayed(qmpStub),
      connectSerial: delayed(() => new PassThrough() as any),
    }).boot(resolveVmSpec(), bootOptions());

    const qemus = host.qemus();
    expect(qemus).toHaveLength(2);
    expect(qemus[0].args.join(' ')).toContain('guest-cid=3');
    expect(qemus[1].args.join(' ')).toContain('guest-cid=4');
    expect(instance.record.cid).toBe(4);
    expect(await fs.readdir(cidLockDir)).toEqual(['4']);
    await instance.destroy();
  });

  it('retries with a fresh CID when the host vsock port is held (an orphan bridge)', async () => {
    const { host, bootOptions, hv } = await harness();
    let bridgeSpawns = 0;
    host.onSpawn = (command, _args, options, child) => {
      if (command === 'socat' && ++bridgeSpawns === 1) {
        // socat fails its bind at once: exited by the time QEMU is connectable.
        writeSync(options.stdio[1], 'socat[42] E bind(): Address already in use\n');
        host.exit(child.pid, 1);
      }
    };
    const instance = await hv().boot(resolveVmSpec(), bootOptions());

    expect(host.qemus()).toHaveLength(2);
    expect(host.bridges()[1].args[0]).toBe('VSOCK-LISTEN:9504,reuseaddr,fork');
    expect(instance.record).toMatchObject({ cid: 4, hostPort: 9504 });
    // the first attempt's QEMU was killed, not left running
    expect(host.killPid).toHaveBeenCalledWith(host.qemus()[0].child.pid, 'SIGKILL');
    await instance.destroy();
  });

  it('retries with a fresh port when a forwarded host port was taken meanwhile', async () => {
    const { host, bootOptions, hv } = await harness();
    let qemuSpawns = 0;
    host.onSpawn = (command, _args, options, child) => {
      if (command.includes('qemu-system') && ++qemuSpawns === 1) {
        failWith(
          options,
          child,
          host,
          "qemu-system-x86_64: -netdev user,id=net0,ipv6=off,hostfwd=tcp:127.0.0.1:50000-:8080: Could not set up host forwarding rule 'tcp:127.0.0.1:50000-:8080'\n",
        );
      }
    };
    const logs: string[] = [];
    const instance = await hv({
      connectQmp: delayed(qmpStub),
      connectSerial: delayed(() => new PassThrough() as any),
    }).boot(resolveVmSpec(), bootOptions({ log: (m) => logs.push(m) }));

    expect(instance.record).toMatchObject({ cid: 3, apiHostPort: 50001 });
    expect(logs.some((m) => /host port was taken/.test(m))).toBe(true);
    await instance.destroy();
  });

  it('retries, logging each attempt, while the GPU is still held by a previous VM', async () => {
    const { host, cidLockDir, bootOptions, hv } = await harness();
    let qemuSpawns = 0;
    host.onSpawn = (command, _args, options, child) => {
      // The previous VM's VFIO device file is still open: cdev refuses the bind.
      if (command.includes('qemu-system') && ++qemuSpawns <= 2) {
        failWith(
          options,
          child,
          host,
          'qemu-system-x86_64: -device vfio-pci,host=0000:06:00.0,bus=pcie.gpu0,iommufd=iommufd0,romfile=: vfio 0000:06:00.0: error bind device fd=61 to iommufd=60: Invalid argument\n',
        );
      }
    };
    const logs: string[] = [];
    const instance = await hv({
      connectQmp: delayed(qmpStub),
      connectSerial: delayed(() => new PassThrough() as any),
      vfioGpus: ['0000:06:00.0'],
      gpuBusyRetryDelayMs: 1,
    }).boot(resolveVmSpec({ gpu: true }), bootOptions({ log: (m) => logs.push(m) }));

    expect(host.qemus()).toHaveLength(3);
    const retries = logs.filter((m) => m.includes('still held by a previous VM'));
    expect(retries).toHaveLength(2);
    expect(retries[0]).toContain('retry 1/9');
    expect(retries[1]).toContain('retry 2/9');
    expect(await fs.readdir(cidLockDir)).toHaveLength(1);
    await instance.destroy();
  });

  it('gives up with QEMU’s error once the GPU-busy retries are spent', async () => {
    const { host, cidLockDir, workRoot, bootOptions, hv } = await harness();
    host.onSpawn = (command, _args, options, child) => {
      if (command.includes('qemu-system')) {
        failWith(
          options,
          child,
          host,
          'vfio 0000:06:00.0: error bind device fd=61 to iommufd=60: Invalid argument\n',
        );
      }
    };
    await expect(
      hv({
        connectQmp: () => new Promise(() => undefined),
        connectSerial: () => new Promise(() => undefined),
        vfioGpus: ['0000:06:00.0'],
        gpuBusyRetryDelayMs: 1,
      }).boot(resolveVmSpec({ gpu: true }), bootOptions()),
    ).rejects.toThrow(/error bind device fd=61 to iommufd=60: Invalid argument/);
    expect(await fs.readdir(cidLockDir)).toEqual([]);
    expect(await vmDirs(workRoot)).toEqual([]);
  });

  it('keeps the GPU reserved on destroy until the killed QEMU has been reaped', async () => {
    const { host, bootOptions, hv } = await harness();
    host.onSpawn = (command, _args, _options, child) => {
      // A dying QEMU: SIGKILL lands, but it is reaped only later.
      if (command.includes('qemu-system')) host.procs.get(child.pid)!.stubborn = true;
    };
    const hypervisor = hv({ vfioGpus: ['0000:06:00.0'] });
    const gpuSpec = resolveVmSpec({ gpu: true });

    const first = await hypervisor.boot(gpuSpec, bootOptions());
    const destroying = first.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(host.killPid).toHaveBeenCalledWith(first.record.qemuPid, 'SIGKILL');
    await expect(hypervisor.boot(gpuSpec, bootOptions())).rejects.toThrow(
      /none are available/,
    );

    host.exit(first.record.qemuPid, null, 'SIGKILL');
    await destroying;
    const second = await hypervisor.boot(gpuSpec, bootOptions());
    const destroyingSecond = second.destroy();
    host.exit(second.record.qemuPid, null, 'SIGKILL');
    await destroyingSecond;
  });

  it('reaps QEMU, the bridge, the work dir and the CID lock when a boot fails', async () => {
    const { host, cidLockDir, workRoot, bootOptions, hv } = await harness();
    await expect(
      hv({
        connectQmp: async () => {
          throw new Error('qmp never came up');
        },
      }).boot(resolveVmSpec(), bootOptions()),
    ).rejects.toThrow(/qmp never came up/);

    const [qemu] = host.qemus();
    const [bridge] = host.bridges();
    expect(host.killPid).toHaveBeenCalledWith(qemu.child.pid, 'SIGKILL');
    expect(host.killPid).toHaveBeenCalledWith(-bridge.child.pid, 'SIGKILL');
    expect(host.procs.size).toBe(0);
    expect(await vmDirs(workRoot)).toEqual([]);
    expect(await fs.readdir(cidLockDir)).toEqual([]);
  });

  it('fails with QEMU’s own output when it exits during boot', async () => {
    const { host, bootOptions, hv } = await harness();
    host.onSpawn = (command, _args, options, child) => {
      if (command.includes('qemu-system')) {
        failWith(options, child, host, 'qemu-system-x86_64: cannot allocate memory\n');
      }
    };
    await expect(
      hv({ connectQmp: () => new Promise(() => undefined) }).boot(resolveVmSpec(), bootOptions()),
    ).rejects.toThrow(/QEMU exited during boot \(code 1\)\.\nqemu-system-x86_64: cannot allocate memory/);
  });
});

describe('QemuHypervisor.attach', () => {
  /** Boot a VM through one hypervisor (the node before its restart). */
  async function booted(extra: QemuHypervisorOptions = {}) {
    const h = await harness(extra);
    const instance = await h.hv().boot(resolveVmSpec({ gpu: !!extra.vfioGpus }), h.bootOptions());
    return { ...h, record: instance.record };
  }

  it('attaches to a running VM: reconnects QMP and the console, keeps a live bridge', async () => {
    const { host, record, hv } = await booted();
    const qmp = qmpStub();
    const sockets: string[] = [];
    const instance = await hv({
      connectQmp: async (p) => {
        sockets.push(p);
        return qmp;
      },
      connectSerial: async (p) => {
        sockets.push(p);
        return new PassThrough() as any;
      },
    }).attach(JSON.parse(JSON.stringify(record)));

    expect(instance.record).toEqual(record);
    expect(instance.qmp).toBe(qmp);
    expect(sockets).toEqual([
      path.join(record.workdir, 'qmp.sock'),
      path.join(record.workdir, 'serial.sock'),
    ]);
    expect(host.bridges()).toHaveLength(1); // not re-spawned
    await instance.destroy();
  });

  it('re-spawns a dead bridge, detached, and records its pid', async () => {
    const { host, record, hv } = await booted();
    host.exit(record.bridgePid, null, 'SIGKILL');

    const instance = await hv().attach(record);
    const bridges = host.bridges();
    expect(bridges).toHaveLength(2);
    expect(bridges[1].args).toEqual([
      `VSOCK-LISTEN:${record.hostPort},reuseaddr,fork`,
      `UNIX-CONNECT:${record.hostSocket}`,
    ]);
    expect(bridges[1].options.detached).toBe(true);
    expect(bridges[1].child.unref).toHaveBeenCalled();
    expect(instance.record).toEqual({ ...record, bridgePid: bridges[1].child.pid });
    await instance.destroy();
  });

  it('re-spawns the bridge when its pid now belongs to another process', async () => {
    const { host, record, hv } = await booted();
    host.procs.get(record.bridgePid)!.cmd = 'sshd: root@pts/0';
    const instance = await hv().attach(record);
    expect(host.bridges()).toHaveLength(2);
    expect(instance.record.bridgePid).not.toBe(record.bridgePid);
    await instance.destroy();
    // the recycled pid was never killed
    expect(host.killPid).not.toHaveBeenCalledWith(-record.bridgePid, 'SIGKILL');
  });

  it('refuses a record whose QEMU is dead, spawning nothing', async () => {
    const { host, record, hv } = await booted();
    host.exit(record.qemuPid, 0);
    host.exit(record.bridgePid, null, 'SIGKILL');
    await expect(hv().attach(record)).rejects.toBeInstanceOf(VmNotRunningError);
    expect(host.bridges()).toHaveLength(1);
  });

  it('refuses a record whose pid is now another process (command line mismatch)', async () => {
    const { host, record, hv } = await booted();
    host.procs.get(record.qemuPid)!.cmd = 'qemu-system-x86_64 -drive file=/tmp/nosana-vm-other/overlay.qcow2';
    const connectQmp = vi.fn();
    await expect(hv({ connectQmp }).attach(record)).rejects.toThrow(
      /is not running/,
    );
    expect(connectQmp).not.toHaveBeenCalled();
  });

  it('destroys an attached VM: kills it, waits for it to go, frees GPU, CID and work dir', async () => {
    const { host, record, cidLockDir, workRoot, bootOptions, hv } = await booted({
      vfioGpus: ['0000:06:00.0'],
    });
    const hypervisor = hv();
    const instance = await hypervisor.attach(record);
    // The attaching process holds the VM's GPU like its own.
    await expect(
      hypervisor.boot(resolveVmSpec({ gpu: true }), bootOptions()),
    ).rejects.toThrow(/none are available/);

    await instance.destroy();
    expect(host.killPid).toHaveBeenCalledWith(record.qemuPid, 'SIGKILL');
    expect(host.killPid).toHaveBeenCalledWith(-record.bridgePid, 'SIGKILL');
    expect(host.procs.has(record.qemuPid)).toBe(false);
    expect(await fs.readdir(cidLockDir)).toEqual([]);
    expect(await vmDirs(workRoot)).toEqual([]);

    const next = await hypervisor.boot(resolveVmSpec({ gpu: true }), bootOptions());
    expect(next.record.gpus).toEqual(['0000:06:00.0']);
    await next.destroy();
  });

  it('waitForExit on an attached VM resolves once its pid is gone', async () => {
    const { host, record, hv } = await booted();
    const instance = await hv().attach(record);
    let exited = false;
    const exit = instance.waitForExit().then((code) => {
      exited = true;
      return code;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(exited).toBe(false);

    host.exit(record.qemuPid, 0);
    await expect(exit).resolves.toBeNull();
    await instance.destroy();
  });
});

describe('QemuHypervisor.release', () => {
  /** A VM booted by the node before its restart, whose QEMU has since gone. */
  async function dead(extra: QemuHypervisorOptions = {}) {
    const h = await harness(extra);
    const instance = await h.hv().boot(resolveVmSpec({ gpu: !!extra.vfioGpus }), h.bootOptions());
    const { record } = instance;
    h.host.exit(record.qemuPid, null, 'SIGKILL');
    return { ...h, record };
  }

  it('kills the bridge it left, frees its CID lock and removes its work dir', async () => {
    const { host, record, cidLockDir, workRoot, hv } = await dead();

    await hv().release(record);

    expect(host.killPid).toHaveBeenCalledWith(-record.bridgePid, 'SIGKILL');
    expect(await fs.readdir(cidLockDir)).toEqual([]);
    expect(await vmDirs(workRoot)).toEqual([]);
  });

  it('leaves alone a bridge pid that now belongs to another process', async () => {
    const { host, record, hv } = await dead();
    host.procs.get(record.bridgePid)!.cmd = 'sshd: root@pts/0';

    await hv().release(record);

    expect(host.killPid).not.toHaveBeenCalled();
    expect(host.procs.has(record.bridgePid)).toBe(true);
  });

  it('frees the CID lock only while the dead QEMU still owns it', async () => {
    const { record, cidLockDir, hv } = await dead();
    // Reclaimed meanwhile by another node's VM.
    const lock = path.join(cidLockDir, String(record.cid));
    await fs.writeFile(lock, JSON.stringify({ pid: process.pid }));

    await hv().release(record);

    expect(JSON.parse(await fs.readFile(lock, 'utf8'))).toEqual({ pid: process.pid });
  });

  it('frees the GPUs the VM held in this process’s pool', async () => {
    const { host, cidLockDir, bootOptions, hv } = await harness({ vfioGpus: ['0000:06:00.0'] });
    const hypervisor = hv();
    const first = await hypervisor.boot(resolveVmSpec({ gpu: true }), bootOptions());
    host.exit(first.record.qemuPid, null, 'SIGKILL');
    await expect(
      hypervisor.boot(resolveVmSpec({ gpu: true }), bootOptions()),
    ).rejects.toThrow(/none are available/);

    await hypervisor.release(first.record);

    const next = await hypervisor.boot(resolveVmSpec({ gpu: true }), bootOptions());
    expect(next.record.gpus).toEqual(['0000:06:00.0']);
    await next.destroy();
    expect(await fs.readdir(cidLockDir)).toEqual([]);
  });

  it('refuses a VM whose QEMU still runs', async () => {
    const h = await harness();
    const instance = await h.hv().boot(resolveVmSpec(), h.bootOptions());

    await expect(h.hv().release(instance.record)).rejects.toThrow(/still running/);
    expect(h.host.killPid).not.toHaveBeenCalled();
    await instance.destroy();
  });
});

describe('removeWorkDir', () => {
  it('removes a VM work dir and refuses anything else', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qemu-hv-rm-'));
    roots.push(root);
    const dir = path.join(root, 'nosana-vm-abc123');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'overlay.qcow2'), 'x');
    await removeWorkDir(dir);
    expect(await fs.readdir(root)).toEqual([]);
    await expect(removeWorkDir(root)).rejects.toThrow(/not a VM work dir/);
  });
});

describe('QemuHypervisor disk auto-sizing', () => {
  async function diskHarness(opts: QemuHypervisorOptions) {
    const h = await harness({ ...opts });
    return {
      ...h,
      boot: async (spec = resolveVmSpec(), log?: (m: string) => void) => {
        const inst = await h.hv().boot(spec, h.bootOptions({ log }));
        await inst.destroy();
      },
    };
  }

  const resizeTarget = (runCalls: Array<[string, string[]]>) =>
    runCalls.find(([, a]) => a[0] === 'resize')?.[1][2];

  it('grows an unsized disk to free space minus the default reserve', async () => {
    // total 1,000,000 MiB → 10% reserve (100,000) beats the 10 GiB floor.
    const { boot, runCalls } = await diskHarness({
      freeSpace: async () => ({ freeMiB: 500_000, totalMiB: 1_000_000 }),
    });
    await boot();
    expect(resizeTarget(runCalls)).toBe('400000M');
  });

  it('lets an explicit disk size win over auto-sizing', async () => {
    const { boot, runCalls } = await diskHarness({
      freeSpace: async () => ({ freeMiB: 500_000, totalMiB: 1_000_000 }),
    });
    await boot(resolveVmSpec({ disk: '10G' }));
    expect(resizeTarget(runCalls)).toBe('10240M');
  });

  it('honours an explicit disk reserve (VM_HOST_RESERVE_DISK)', async () => {
    const { boot, runCalls } = await diskHarness({
      freeSpace: async () => ({ freeMiB: 50_000, totalMiB: 100_000 }),
      diskReserveMiB: 2048,
    });
    await boot();
    expect(resizeTarget(runCalls)).toBe('47952M');
  });

  it('leaves the overlay at base size when nothing is free to claim', async () => {
    const { boot, runCalls } = await diskHarness({
      freeSpace: async () => ({ freeMiB: 5_000, totalMiB: 1_000_000 }),
    });
    await boot();
    expect(resizeTarget(runCalls)).toBeUndefined();
  });

  it('boots on at base size when an auto-resize fails (qemu-img refuses shrink)', async () => {
    const { boot } = await diskHarness({
      freeSpace: async () => ({ freeMiB: 500_000, totalMiB: 1_000_000 }),
      run: async (_c, a) => {
        if (a[0] === 'resize') throw new Error('Use the --shrink option');
      },
    });
    await boot();
  });

  it('surfaces a resize failure for an explicit disk size', async () => {
    const { boot } = await diskHarness({
      run: async (_c, a) => {
        if (a[0] === 'resize') throw new Error('disk full');
      },
    });
    await expect(boot(resolveVmSpec({ disk: '10G' }))).rejects.toThrow(/disk full/);
  });

  it('sizes an unsized disk to the node budget, not the whole filesystem', async () => {
    const { boot, runCalls } = await diskHarness({
      freeSpace: async () => ({ freeMiB: 500_000, totalMiB: 1_000_000 }),
      diskCapacityMiB: 100_000,
    });
    await boot();
    expect(resizeTarget(runCalls)).toBe('100000M');
  });

  it('bounds the node disk budget by the space actually free', async () => {
    const { boot, runCalls } = await diskHarness({
      freeSpace: async () => ({ freeMiB: 50_000, totalMiB: 1_000_000 }),
      diskCapacityMiB: 500_000,
    });
    await boot();
    expect(resizeTarget(runCalls)).toBe('50000M');
  });

  it('caps an explicit disk request that exceeds the node budget', async () => {
    const logs: string[] = [];
    const { boot, runCalls } = await diskHarness({ diskCapacityMiB: 100_000 });
    await boot(resolveVmSpec({ disk: '500G' }), (m) => logs.push(m));
    expect(resizeTarget(runCalls)).toBe('100000M');
    expect(logs.some((m) => /exceeds node budget/.test(m))).toBe(true);
  });

  it('leaves a request below the node budget untouched', async () => {
    const { boot, runCalls } = await diskHarness({ diskCapacityMiB: 100_000 });
    await boot(resolveVmSpec({ disk: '20G' }));
    expect(resizeTarget(runCalls)).toBe('20480M');
  });
});

describe('QemuHypervisor NUMA pinning', () => {
  async function pinBoot(opts: QemuHypervisorOptions, gpu: boolean) {
    const h = await harness(opts);
    const inst = await h.hv().boot(resolveVmSpec({ gpu }), h.bootOptions());
    await inst.destroy();
    return h.host.qemus()[0];
  }

  it('pins cores+memory to the passed-through GPU’s NUMA node via numactl', async () => {
    const qemu = await pinBoot(
      { vfioGpus: ['0000:01:00.0'], gpuNumaByBdf: { '0000:01:00.0': 1 } },
      true,
    );
    expect(qemu.command).toBe('numactl');
    expect(qemu.args.slice(0, 2)).toEqual(['--cpunodebind=1', '--membind=1']);
    expect(qemu.args[2]).toContain('qemu-system'); // the wrapped qemu binary
    expect(qemu.args.join(' ')).toContain('vfio-pci,host=0000:01:00.0');
    expect(qemu.options.detached).toBe(true);
  });

  it('an explicit numaNode overrides the GPU’s node', async () => {
    const qemu = await pinBoot(
      {
        vfioGpus: ['0000:01:00.0'],
        gpuNumaByBdf: { '0000:01:00.0': 1 },
        numaNode: 0,
      },
      true,
    );
    expect(qemu.args.slice(0, 2)).toEqual(['--cpunodebind=0', '--membind=0']);
  });

  it('does not pin when there is no GPU node and no explicit node', async () => {
    const qemu = await pinBoot({}, false);
    expect(qemu.command).toContain('qemu-system');
  });

  it('pins a GPU-less VM when an explicit numaNode is set', async () => {
    const qemu = await pinBoot({ numaNode: 1 }, false);
    expect(qemu.command).toBe('numactl');
    expect(qemu.args.slice(0, 2)).toEqual(['--cpunodebind=1', '--membind=1']);
  });
});
