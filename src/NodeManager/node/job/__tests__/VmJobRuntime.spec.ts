import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveJobRuntimeStatus, type JobRuntimeStatus } from '@nosana/job-runtime/host';
import { VmNotRunningError, type VmRecord } from '@nosana/vm-orchestrator';

import { VmJobRuntime, type VmJobRuntimeConfig } from '../VmJobRuntime.js';

vi.mock('@nosana/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nosana/common')>()),
  applyLoggingProxyToClass: vi.fn(),
}));

const JOB = 'job-abc';
const SEED = JSON.stringify({ version: 1, resources: { images: {}, volumes: {} } });
const IMAGE = 'https://images.example.com/golden-20261027.qcow2';
const IMAGE_PATH = '/cache/golden-20261027.qcow2';

/** A VM as the fake hypervisor runs it: its QEMU exits when told to. */
class FakeVm {
  record: VmRecord;
  private exitWith!: (code: number | null) => void;
  private readonly exit = new Promise<number | null>((resolve) => (this.exitWith = resolve));
  /** Whether the guest stops on ACPI powerdown. */
  stopsOnPowerdown = true;
  shutdown = vi.fn(async () => {
    if (this.stopsOnPowerdown) this.exitWith(0);
  });
  destroy = vi.fn(async () => {
    this.exitWith(null);
    fs.rmSync(this.record.workdir, { recursive: true, force: true });
  });
  constructor(record: VmRecord) {
    this.record = record;
  }
  waitForExit() {
    return this.exit;
  }
  /** QEMU exits by itself (killed, crashed, the guest powered off). */
  quit() {
    this.exitWith(1);
  }
}

describe('VmJobRuntime', () => {
  let tmp: string;
  let workRoot: string;
  let hostDir: string;
  let vms: Record<string, VmRecord>;
  let repository: any;
  let hypervisor: any;
  /** The VMs whose QEMU runs, by pid. */
  let running: Map<number, FakeVm>;
  let booted: FakeVm[];
  let nextPid: number;
  let resolveImage: ReturnType<typeof vi.fn>;
  let sweepImageCache: ReturnType<typeof vi.fn>;
  let commandLines: string[] | undefined;
  let config: VmJobRuntimeConfig;

  const statusFile = () => path.join(hostDir, 'status.json');
  const writeStatus = (result?: JobRuntimeStatus['result']) =>
    fs.writeFileSync(
      statusFile(),
      JSON.stringify({
        ...deriveJobRuntimeStatus({ status: 'running', startTime: 1, opStates: [] }),
        ...(result ? { result } : {}),
      }),
    );

  /** A work dir as QemuHypervisor makes one, with its overlay. */
  const makeWorkDir = (name: string, ageMs = 60 * 60 * 1000) => {
    const dir = path.join(workRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'overlay.qcow2'), '');
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(dir, at, at);
    return dir;
  };

  const recordFor = (job: string, alive: boolean): VmRecord => {
    const pid = nextPid++;
    const record: VmRecord = {
      workdir: makeWorkDir(`nosana-vm-${job}`),
      qemuPid: pid,
      bridgePid: pid + 1000,
      cid: pid,
      hostPort: 9500 + pid,
      apiHostPort: 40000 + pid,
      ports: [{ hostPort: 40000 + pid, guestPort: 8080 }],
      imagePath: IMAGE_PATH,
      hostSocket: path.join(tmp, 'jobs', job, 'host.sock'),
      gpus: [],
    };
    vms[job] = record;
    if (alive) running.set(pid, new FakeVm(record));
    return record;
  };

  const runtime = () =>
    new VmJobRuntime(hypervisor, repository, config, {
      pidCommand: async (pid) => {
        const vm = running.get(pid);
        return vm ? `qemu-system-x86_64 -drive file=${vm.record.workdir}/overlay.qcow2` : undefined;
      },
      commandLines: async () => commandLines,
      sweepImageCache,
      statusPollMs: 5,
      shutdownGraceMs: 50,
      outputPollMs: 5,
    });

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vmjr-'));
    workRoot = path.join(tmp, 'work');
    hostDir = path.join(tmp, 'jobs', JOB);
    fs.mkdirSync(workRoot);
    fs.mkdirSync(hostDir, { recursive: true });
    fs.writeFileSync(path.join(hostDir, 'seed.json'), SEED);

    vms = {};
    repository = {
      getVm: vi.fn((job: string) => vms[job]),
      setVm: vi.fn((job: string, record: VmRecord) => (vms[job] = record)),
      deleteVm: vi.fn((job: string) => delete vms[job]),
      listVms: vi.fn(() => vms),
    };
    running = new Map();
    booted = [];
    nextPid = 100;
    hypervisor = {
      boot: vi.fn(async () => {
        const pid = nextPid++;
        const workdir = path.join(workRoot, `nosana-vm-boot${pid}`);
        fs.mkdirSync(workdir);
        const vm = new FakeVm({
          workdir,
          qemuPid: pid,
          bridgePid: pid + 1000,
          cid: 3,
          hostPort: 9503,
          apiHostPort: 41000,
          ports: [{ hostPort: 41000, guestPort: 8080 }],
          imagePath: IMAGE_PATH,
          hostSocket: path.join(hostDir, 'host.sock'),
          gpus: [],
        });
        running.set(pid, vm);
        booted.push(vm);
        return vm;
      }),
      attach: vi.fn(async (record: VmRecord) => {
        const vm = running.get(record.qemuPid);
        if (!vm) throw new VmNotRunningError(record);
        return vm;
      }),
      // What a dead VM left: its bridge, CID, GPUs and work dir.
      release: vi.fn(async (record: VmRecord) => {
        fs.rmSync(record.workdir, { recursive: true, force: true });
      }),
    };
    resolveImage = vi.fn(async () => IMAGE_PATH);
    sweepImageCache = vi.fn(async () => undefined);
    commandLines = [];
    config = {
      image: IMAGE,
      resolveImage,
      cacheDir: path.join(workRoot, 'nosana-vm-images'),
      workRoot,
      capacity: { vcpus: 6, memoryMiB: 32768 },
      gpu: true,
      gpuPowerLimitWatts: 300,
      runtimeImage: 'nosana/job-runtime:1.2.3',
      nodeAddress: 'node-xyz',
      network: 'devnet',
      rpc: 'https://rpc.example.com',
      frp: { serverAddr: 'frp.example.com', serverPort: 7000, containerImage: 'frpc:1' },
      resourceManagerImage: 'resource-manager:1',
      nodeVersion: '1.0.0',
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('keeps no cache, never restarts, and is never outdated', async () => {
    const vm = runtime();
    expect(vm.keepsCache).toBe(false);
    expect(vm.restartsRuntime).toBe(false);
    expect(await vm.isOutdated()).toBe(false);
    await vm.restart(JOB);
  });

  describe('prepare', () => {
    it('resolves the golden image, then sweeps the cache keeping it', async () => {
      await runtime().prepare();

      expect(resolveImage).toHaveBeenCalledWith(IMAGE);
      expect(sweepImageCache).toHaveBeenCalledWith(
        config.cacheDir,
        [IMAGE],
        workRoot,
        expect.anything(),
      );
    });

    it('refuses to without GOLDEN_VM_IMAGE', async () => {
      config.image = '';
      await expect(runtime().prepare()).rejects.toThrow('GOLDEN_VM_IMAGE is not set');
      await expect(runtime().start(JOB, hostDir, 'onchain')).rejects.toThrow(
        'GOLDEN_VM_IMAGE is not set',
      );
      expect(hypervisor.boot).not.toHaveBeenCalled();
    });

    it('names the image when it cannot be had, and the job’s start tries again', async () => {
      resolveImage.mockRejectedValue(new TypeError('fetch failed'));
      const vm = runtime();

      await expect(vm.prepare()).rejects.toThrow(
        `Failed to get the golden VM image ${IMAGE}: fetch failed`,
      );
      await expect(vm.start(JOB, hostDir, 'onchain')).rejects.toThrow(
        `Failed to get the golden VM image ${IMAGE}: fetch failed`,
      );
      expect(resolveImage).toHaveBeenCalledTimes(2);
      expect(hypervisor.boot).not.toHaveBeenCalled();
    });
  });

  describe('start', () => {
    it('boots the job’s VM with its seed and the sidecar’s environment, and records it', async () => {
      await runtime().start(JOB, hostDir, 'onchain');

      expect(hypervisor.boot).toHaveBeenCalledOnce();
      const [spec, options] = hypervisor.boot.mock.calls[0];
      expect(spec).toEqual({
        vcpus: 6,
        memoryMiB: 32768,
        diskMiB: undefined,
        gpu: true,
        expose: [],
      });
      expect(options).toMatchObject({
        imagePath: IMAGE_PATH,
        hostSocket: path.join(hostDir, 'host.sock'),
      });
      expect(options.cloudInit).toEqual({
        seed: SEED,
        env: {
          JOB_ADDRESS: JOB,
          JOB_KIND: 'onchain',
          NODE_ADDRESS: 'node-xyz',
          NOSANA_NETWORK: 'devnet',
          SOLANA_RPC: 'https://rpc.example.com',
          CONTAINER_RUNTIME: 'docker',
          DOCKER_SOCKET: '/var/run/docker.sock',
          GPU: 'all',
          FRP_SERVER_ADDR: 'frp.example.com',
          FRP_SERVER_PORT: '7000',
          FRP_SERVER_IMAGE: 'frpc:1',
          RESOURCE_MANAGER_IMAGE: 'resource-manager:1',
          NOSANA_NODE_VERSION: '1.0.0',
          JOB_RUNTIME_PORT: '8080',
        },
        jobRuntimeImage: 'nosana/job-runtime:1.2.3',
        gpuPowerLimit: 300,
      });
      expect(repository.setVm).toHaveBeenCalledWith(JOB, booted[0].record);
      expect(await runtime().has(JOB)).toBe(true);
    });

    it('gives an inline run’s entries console, and leaves out what the node does not have', async () => {
      config.rpc = undefined;
      config.gpu = false;
      config.gpuPowerLimitWatts = undefined;
      await runtime().start(JOB, hostDir, 'inline', 'entries');

      const [spec, { cloudInit }] = hypervisor.boot.mock.calls[0];
      expect(spec.gpu).toBe(false);
      expect(cloudInit).not.toHaveProperty('gpuPowerLimit');
      expect(cloudInit.env).not.toHaveProperty('SOLANA_RPC');
      expect(cloudInit.env).toMatchObject({
        JOB_KIND: 'inline',
        JOB_RUNTIME_CONSOLE: 'entries',
        FORCE_COLOR: '1',
      });
    });

    it('destroys a VM the job already has first', async () => {
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      await vm.start(JOB, hostDir, 'onchain');

      expect(booted[0].destroy).toHaveBeenCalledOnce();
      expect(vms[JOB]).toBe(booted[1].record);
    });
  });

  it('has a VM for a job with a record, running or not', async () => {
    expect(await runtime().has(JOB)).toBe(false);
    recordFor(JOB, false);
    expect(await runtime().has(JOB)).toBe(true);
  });

  describe('wait', () => {
    it('powers the guest down once the status carries the result, then destroys it', async () => {
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      const [instance] = booted;
      const waiting = vm.wait(JOB);

      writeStatus();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(instance.shutdown).not.toHaveBeenCalled();

      writeStatus({ ipfsHash: 'Qm' });
      expect(await waiting).toEqual({ exitCode: 0 });
      expect(instance.shutdown).toHaveBeenCalledOnce();
      expect(instance.destroy).toHaveBeenCalledOnce();
      expect(instance.shutdown.mock.invocationCallOrder[0]).toBeLessThan(
        instance.destroy.mock.invocationCallOrder[0],
      );
      // The record stays until the job's runtime is removed.
      expect(vms[JOB]).toBeDefined();
    });

    it('destroys a guest that ignores the powerdown after the grace', async () => {
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      booted[0].stopsOnPowerdown = false;
      writeStatus({ error: 'failed' });

      expect(await vm.wait(JOB)).toEqual({ exitCode: 0 });
      expect(booted[0].destroy).toHaveBeenCalledOnce();
    });

    it('answers exit 1 when QEMU goes before the result', async () => {
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      const waiting = vm.wait(JOB);
      booted[0].quit();

      expect(await waiting).toEqual({ exitCode: 1 });
      expect(booted[0].shutdown).not.toHaveBeenCalled();
      expect(booted[0].destroy).toHaveBeenCalledOnce();
    });

    it('attaches to the VM a previous node process booted, and follows it', async () => {
      await runtime().start(JOB, hostDir, 'onchain');
      const [instance] = booted;
      // The bridge was gone: attach started another.
      hypervisor.attach.mockImplementation(async (record: VmRecord) => {
        instance.record = { ...record, bridgePid: 4242 };
        return instance;
      });

      const next = runtime();
      const waiting = next.wait(JOB);
      writeStatus({ ipfsHash: 'Qm' });

      expect(await waiting).toEqual({ exitCode: 0 });
      expect(hypervisor.attach).toHaveBeenCalledOnce();
      expect(vms[JOB].bridgePid).toBe(4242);
      expect(instance.destroy).toHaveBeenCalledOnce();
    });

    it('answers exit 1 at once for a recorded VM whose QEMU is gone, releasing what it left but keeping the record', async () => {
      const record = recordFor(JOB, false);

      expect(await runtime().wait(JOB)).toEqual({ exitCode: 1 });
      expect(hypervisor.release).toHaveBeenCalledWith(record);
      expect(vms[JOB]).toBe(record);
    });

    it('still answers exit 1 when releasing a dead VM fails', async () => {
      recordFor(JOB, false);
      hypervisor.release.mockRejectedValue(new Error('EACCES'));

      expect(await runtime().wait(JOB)).toEqual({ exitCode: 1 });
    });

    it('answers exit 1 for a VM it cannot attach to', async () => {
      recordFor(JOB, true);
      hypervisor.attach.mockRejectedValue(new Error('QMP refused'));

      expect(await runtime().wait(JOB)).toEqual({ exitCode: 1 });
      expect(vms[JOB]).toBeDefined();
    });

    it('answers gone for a job without a VM', async () => {
      expect(await runtime().wait(JOB)).toBeUndefined();
    });

    it('answers exit 1 when the VM is removed while it waits', async () => {
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      const waiting = vm.wait(JOB);
      await vm.remove(JOB);

      expect(await waiting).toEqual({ exitCode: 1 });
      expect(booted[0].destroy).toHaveBeenCalledOnce();
    });
  });

  describe('remove', () => {
    it('destroys the VM it booted, drops its record and sweeps the image cache', async () => {
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      await vm.remove(JOB);

      expect(booted[0].destroy).toHaveBeenCalledOnce();
      expect(vms[JOB]).toBeUndefined();
      expect(sweepImageCache).toHaveBeenCalledWith(
        config.cacheDir,
        [IMAGE],
        workRoot,
        expect.anything(),
      );
    });

    it('attaches to destroy a running VM it did not boot', async () => {
      const record = recordFor(JOB, true);
      const instance = running.get(record.qemuPid)!;
      await runtime().remove(JOB);

      expect(instance.destroy).toHaveBeenCalledOnce();
      expect(vms[JOB]).toBeUndefined();
    });

    it('releases what a VM whose QEMU is gone left, and drops its record', async () => {
      const record = recordFor(JOB, false);
      await runtime().remove(JOB);

      expect(hypervisor.release).toHaveBeenCalledWith(record);
      expect(fs.existsSync(record.workdir)).toBe(false);
      expect(vms[JOB]).toBeUndefined();
    });

    it('keeps the record of a dead VM it could not release', async () => {
      recordFor(JOB, false);
      hypervisor.release.mockRejectedValue(new Error('EACCES'));
      await runtime().remove(JOB).catch(() => undefined);

      expect(vms[JOB]).toBeDefined();
    });

    it('does nothing much for a job without a VM', async () => {
      await expect(runtime().remove(JOB)).resolves.toBeUndefined();
      expect(sweepImageCache).toHaveBeenCalledOnce();
    });
  });

  describe('sweep', () => {
    it('destroys every VM but the live job’s, and removes what VMs left unrecorded', async () => {
      const live = recordFor('live', true);
      const other = recordFor('other', true);
      const otherVm = running.get(other.qemuPid)!;
      const dead = recordFor('dead', false);
      const orphan = makeWorkDir('nosana-vm-orphan');
      const coTenant = makeWorkDir('nosana-vm-cotenant');
      const booting = makeWorkDir('nosana-vm-booting', 1_000);
      const cache = path.join(workRoot, 'nosana-vm-images');
      fs.mkdirSync(path.join(cache, 'golden'), { recursive: true });
      const at = new Date(0);
      fs.utimesSync(cache, at, at);
      commandLines = [`qemu-system-x86_64 -drive file=${coTenant}/overlay.qcow2`];

      await runtime().sweep('live');

      expect(Object.keys(vms)).toEqual(['live']);
      expect(fs.existsSync(live.workdir)).toBe(true);
      expect(running.get(live.qemuPid)!.destroy).not.toHaveBeenCalled();
      expect(otherVm.destroy).toHaveBeenCalledOnce();
      expect(hypervisor.release).toHaveBeenCalledWith(dead);
      expect(hypervisor.release).toHaveBeenCalledOnce();
      expect(fs.existsSync(dead.workdir)).toBe(false);
      expect(fs.existsSync(orphan)).toBe(false);
      // A co-tenant's VM, one being booted, and the image cache stay.
      expect(fs.existsSync(coTenant)).toBe(true);
      expect(fs.existsSync(booting)).toBe(true);
      expect(fs.existsSync(path.join(cache, 'golden'))).toBe(true);
      expect(sweepImageCache).toHaveBeenCalledOnce();
    });

    it('removes no unrecorded work dir when the processes cannot be listed', async () => {
      const orphan = makeWorkDir('nosana-vm-orphan');
      commandLines = undefined;

      await runtime().sweep();

      expect(fs.existsSync(orphan)).toBe(true);
    });

    it('keeps the record of a VM it cannot destroy, for the next sweep', async () => {
      recordFor('stuck', true);
      hypervisor.attach.mockRejectedValue(new Error('QMP refused'));

      await runtime().sweep();

      expect(vms.stuck).toBeDefined();
    });
  });

  describe('output', () => {
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
    };

    it('follows the serial console file from its start as it grows, after it is removed too', async () => {
      const record = recordFor(JOB, true);
      const consoleLog = path.join(record.workdir, 'console.log');
      fs.writeFileSync(consoleLog, '[    0.000000] Linux version\n');
      let text = '';
      const read = vi.fn((_stream: string, chunk: string) => (text += chunk));

      const stop = await runtime().output(JOB, read);
      await until(() => text.includes('Linux'));
      fs.appendFileSync(consoleLog, '\u001e{"type":"entry"}\r\n');
      // A UTF-8 character split across two writes comes out whole.
      const euro = Buffer.from('€\n');
      fs.appendFileSync(consoleLog, euro.subarray(0, 1));
      await until(() => text.includes('entry'));
      fs.appendFileSync(consoleLog, euro.subarray(1));
      await until(() => text.includes('€'));
      // The VM's removal unlinks the file; the last of it is still read.
      fs.appendFileSync(consoleLog, 'reboot: Power down\n');
      fs.rmSync(record.workdir, { recursive: true, force: true });
      await until(() => text.includes('Power down'));
      stop!();

      expect(text).toBe(
        '[    0.000000] Linux version\n\u001e{"type":"entry"}\r\n€\nreboot: Power down\n',
      );
      expect(read.mock.calls.every(([stream]) => stream === 'stdout')).toBe(true);
    });

    it('waits for a console file not written yet, and stops when told', async () => {
      const record = recordFor(JOB, true);
      const read = vi.fn();

      const stop = await runtime().output(JOB, read);
      await new Promise((r) => setTimeout(r, 20));
      fs.writeFileSync(path.join(record.workdir, 'console.log'), 'boot\n');
      await until(() => read.mock.calls.length > 0);
      expect(read).toHaveBeenCalledWith('stdout', 'boot\n');

      stop!();
      await new Promise((r) => setTimeout(r, 20));
      fs.appendFileSync(path.join(record.workdir, 'console.log'), 'after\n');
      await new Promise((r) => setTimeout(r, 30));
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('is undefined for a job without a VM', async () => {
      expect(await runtime().output(JOB, vi.fn())).toBeUndefined();
    });
  });

  describe('url', () => {
    it('is the job API’s forwarded port while QEMU runs', async () => {
      const record = recordFor(JOB, true);
      expect(await runtime().url(JOB)).toBe(`http://127.0.0.1:${record.apiHostPort}`);
    });

    it('is undefined once QEMU is gone, or without a VM', async () => {
      expect(await runtime().url(JOB)).toBeUndefined();
      recordFor(JOB, false);
      expect(await runtime().url(JOB)).toBeUndefined();
    });
  });
});
