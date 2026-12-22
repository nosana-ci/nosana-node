import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  VmNotRunningError,
  type Hypervisor,
  type sweepVmImageCache,
  type VmRecord,
} from '@nosana/vm-orchestrator';

import type { NodeRepository } from '../../../repository/NodeRepository.js';
import type { JobRuntimeEnvironment } from '../JobRuntimeEnvironment.js';
import { VmJobRuntime } from '../VmJobRuntime.js';
import type { VmJobRuntimeConfig } from '../VmJobRuntimeConfig.js';

vi.mock('../../../sdk/index.js', () => ({
  signFrpToken: async (subject: string) => `signed-${subject}`,
}));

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
  private exitWith: (code: number | null) => void = () => undefined;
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

/** Each of the hypervisor's methods, as a mock. */
type FakeHypervisor = { [Method in keyof Hypervisor]: Mock<Hypervisor[Method]> };

/** The node repository's VM records, as mocks. */
interface FakeRepository {
  getVm: Mock<NodeRepository['getVm']>;
  setVm: Mock<NodeRepository['setVm']>;
  deleteVm: Mock<NodeRepository['deleteVm']>;
  listVms: Mock<NodeRepository['listVms']>;
}

describe('VmJobRuntime', () => {
  let tmp: string;
  let workRoot: string;
  let hostDir: string;
  let vms: Record<string, VmRecord>;
  let repository: FakeRepository;
  let hypervisor: FakeHypervisor;
  /** The VMs whose QEMU runs, by pid. */
  let running: Map<number, FakeVm>;
  let booted: FakeVm[];
  let nextPid: number;
  let resolveImage: Mock<(image: string) => Promise<string>>;
  let sweepImageCache: Mock<typeof sweepVmImageCache>;
  let config: VmJobRuntimeConfig;
  /** The session's signal that the job's status carries its result. */
  let result: Promise<void>;
  let reportResult: () => void;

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
      apiHostPort: 40000 + pid,
      hostSocket: path.join(tmp, 'jobs', job, 'host.sock'),
      gpus: [],
    };
    vms[job] = record;
    if (alive) running.set(pid, new FakeVm(record));
    return record;
  };

  /** The running fake VM of a record; fails the test when there is none. */
  const runningVm = (record: VmRecord): FakeVm => {
    const vm = running.get(record.qemuPid);
    if (!vm) throw new Error(`no VM runs as pid ${record.qemuPid}`);
    return vm;
  };

  const runtime = () =>
    new VmJobRuntime(
      { ...config, shutdownGraceMs: 50, outputPollMs: 5 },
      {
        hypervisor,
        repository: repository as unknown as NodeRepository,
        resolveImage,
        sweepImageCache,
      },
    );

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
      setVm: vi.fn((job: string, record: VmRecord) => {
        vms[job] = record;
      }),
      deleteVm: vi.fn((job: string) => {
        delete vms[job];
      }),
      listVms: vi.fn(() => vms),
    };
    running = new Map();
    booted = [];
    nextPid = 100;
    hypervisor = {
      boot: vi.fn<Hypervisor['boot']>(async () => {
        const pid = nextPid++;
        const workdir = path.join(workRoot, `nosana-vm-boot${pid}`);
        fs.mkdirSync(workdir);
        const vm = new FakeVm({
          workdir,
          qemuPid: pid,
          bridgePid: pid + 1000,
          cid: 3,
          apiHostPort: 41000,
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
      isRunning: vi.fn(async (record: VmRecord) => running.has(record.qemuPid)),
      sweepWorkDirs: vi.fn(async () => undefined),
    };
    result = new Promise((resolve) => (reportResult = resolve));
    resolveImage = vi.fn(async () => IMAGE_PATH);
    sweepImageCache = vi.fn(async () => undefined);
    config = {
      image: IMAGE,
      cacheDir: path.join(workRoot, 'nosana-vm-images'),
      workRoot,
      spec: { vcpus: 6, memoryMiB: 32768, gpus: ['0000:07:00.0'], diskMiB: 819200 },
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

  it('keeps no cache, and neither restarts nor replaces a VM', () => {
    const vm: JobRuntimeEnvironment = runtime();
    expect(vm.cacheSnapshot()).toEqual({
      images: {},
      volumes: {},
      marketImages: [],
      marketVolumes: [],
    });
    expect(vm.restart).toBeUndefined();
    expect(vm.isOutdated).toBeUndefined();
  });

  it('includes minDiskSpaceGb in cacheSnapshot when configured', () => {
    config.getMinDiskSpaceGb = () => 40;
    const vm: JobRuntimeEnvironment = runtime();
    expect(vm.cacheSnapshot()).toEqual({
      images: {},
      volumes: {},
      marketImages: [],
      marketVolumes: [],
      minDiskSpaceGb: 40,
    });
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
        gpus: ['0000:07:00.0'],
        diskMiB: 819200,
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
          FRP_SERVER_ADDR: 'frp.example.com',
          FRP_SERVER_PORT: '7000',
          FRP_SERVER_IMAGE: 'frpc:1',
          FRP_TOKEN: `signed-${JOB}`,
          RESOURCE_MANAGER_IMAGE: 'resource-manager:1',
          NOSANA_NODE_VERSION: '1.0.0',
          JOB_RUNTIME_PORT: '8080',
          JOB_RUNTIME_IMAGE: 'nosana/job-runtime:1.2.3',
          GPU_POWER_LIMIT: '300',
        },
      });
      expect(repository.setVm).toHaveBeenCalledWith(JOB, booted[0].record);
      expect(await runtime().has(JOB)).toBe(true);
    });

    it('shows its setup only as log events, its boot steps never reported', async () => {
      const { logEmitter } = await import('@nosana/common');
      const events: Array<{ method: string; type: string }> = [];
      const listen = (event: { class: string; method: string; type: string }) => {
        if (event.class === 'VmJobRuntime') events.push(event);
      };
      logEmitter.on('log', listen);
      const print = vi.spyOn(console, 'log');
      hypervisor.boot.mockImplementationOnce(async (_spec, options) => {
        options.log?.('Starting QEMU');
        throw new Error('QEMU exited');
      });

      try {
        await expect(runtime().start(JOB, hostDir, 'onchain')).rejects.toThrow('QEMU exited');
        await runtime().start(JOB, hostDir, 'onchain');
      } finally {
        logEmitter.off('log', listen);
      }

      expect(events.map(({ method, type }) => `${method}:${type}`)).toEqual([
        'setup:call',
        'setup:error',
        'setup:call',
        'setup:return',
      ]);
      expect(print).not.toHaveBeenCalled();
    });

    it('gives an inline run’s entries console, and leaves out what the node does not have', async () => {
      config.rpc = undefined;
      config.gpuPowerLimitWatts = undefined;
      await runtime().start(JOB, hostDir, 'inline', 'entries');

      const [, { cloudInit }] = hypervisor.boot.mock.calls[0];
      expect(cloudInit.env).not.toHaveProperty('GPU_POWER_LIMIT');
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
    it('powers the guest down once the result is reported, then destroys it', async () => {
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      const [instance] = booted;
      const waiting = vm.wait(JOB, result);

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(instance.shutdown).not.toHaveBeenCalled();

      reportResult();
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
      reportResult();

      expect(await vm.wait(JOB, result)).toEqual({ exitCode: 0 });
      expect(booted[0].destroy).toHaveBeenCalledOnce();
    });

    it('answers exit 1 when QEMU goes before the result', async () => {
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      const waiting = vm.wait(JOB, result);
      booted[0].quit();

      expect(await waiting).toEqual({ exitCode: 1 });
      expect(booted[0].shutdown).not.toHaveBeenCalled();
      expect(booted[0].destroy).toHaveBeenCalledOnce();
    });

    it('keeps the console of a VM that stops before its result, printing its last lines', async () => {
      const printError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
      fs.writeFileSync(path.join(booted[0].record.workdir, 'console.log'), `${lines.join('\n')}\n`);
      const waiting = vm.wait(JOB, result);
      booted[0].quit();
      await waiting;

      const kept = path.join(workRoot, 'logs', `${JOB}.console.log`);
      expect(fs.readFileSync(kept, 'utf8')).toBe(`${lines.join('\n')}\n`);
      const [message] = printError.mock.calls[0] as [string];
      expect(message).toContain(`its console is kept at ${kept}`);
      expect(message).toContain('line 10\n');
      expect(message).not.toContain('line 9\n');
      expect(message.endsWith('line 39')).toBe(true);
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
      const waiting = next.wait(JOB, result);
      reportResult();

      expect(await waiting).toEqual({ exitCode: 0 });
      expect(hypervisor.attach).toHaveBeenCalledOnce();
      expect(vms[JOB].bridgePid).toBe(4242);
      expect(instance.destroy).toHaveBeenCalledOnce();
    });

    it('answers exit 1 at once for a recorded VM whose QEMU is gone, releasing what it left but keeping the record', async () => {
      const record = recordFor(JOB, false);

      expect(await runtime().wait(JOB, result)).toEqual({ exitCode: 1 });
      expect(hypervisor.release).toHaveBeenCalledWith(record);
      expect(vms[JOB]).toBe(record);
    });

    it('still answers exit 1 when releasing a dead VM fails', async () => {
      recordFor(JOB, false);
      hypervisor.release.mockRejectedValue(new Error('EACCES'));

      expect(await runtime().wait(JOB, result)).toEqual({ exitCode: 1 });
    });

    it('answers exit 1 for a VM it cannot attach to', async () => {
      recordFor(JOB, true);
      hypervisor.attach.mockRejectedValue(new Error('QMP refused'));

      expect(await runtime().wait(JOB, result)).toEqual({ exitCode: 1 });
      expect(vms[JOB]).toBeDefined();
    });

    it('answers gone for a job without a VM', async () => {
      expect(await runtime().wait(JOB, result)).toBeUndefined();
    });

    it('answers exit 1 when the VM is removed while it waits', async () => {
      const vm = runtime();
      await vm.start(JOB, hostDir, 'onchain');
      const waiting = vm.wait(JOB, result);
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
      const instance = runningVm(record);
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
      await runtime()
        .remove(JOB)
        .catch(() => undefined);

      expect(vms[JOB]).toBeDefined();
    });

    it('does nothing much for a job without a VM', async () => {
      await expect(runtime().remove(JOB)).resolves.toBeUndefined();
      expect(sweepImageCache).toHaveBeenCalledOnce();
    });
  });

  describe('sweep', () => {
    it('destroys every VM but the live job’s, then sweeps the work dirs but the records’, then the images', async () => {
      const live = recordFor('live', true);
      const other = recordFor('other', true);
      const otherVm = runningVm(other);
      const dead = recordFor('dead', false);

      await runtime().sweep('live');

      expect(Object.keys(vms)).toEqual(['live']);
      expect(fs.existsSync(live.workdir)).toBe(true);
      expect(runningVm(live).destroy).not.toHaveBeenCalled();
      expect(otherVm.destroy).toHaveBeenCalledOnce();
      expect(hypervisor.release).toHaveBeenCalledWith(dead);
      expect(hypervisor.release).toHaveBeenCalledOnce();
      expect(fs.existsSync(dead.workdir)).toBe(false);
      expect(hypervisor.sweepWorkDirs).toHaveBeenCalledWith([live.workdir]);
      expect(sweepImageCache).toHaveBeenCalledOnce();
      expect(hypervisor.sweepWorkDirs.mock.invocationCallOrder[0]).toBeLessThan(
        sweepImageCache.mock.invocationCallOrder[0],
      );
    });

    it('keeps the record of a VM it cannot destroy, for the next sweep', async () => {
      recordFor('stuck', true);
      hypervisor.attach.mockRejectedValue(new Error('QMP refused'));

      await runtime().sweep();

      expect(vms.stuck).toBeDefined();
    });
  });

  describe('output', () => {
    it('follows the VM’s serial console file from its start, all of it as stdout', async () => {
      const record = recordFor(JOB, true);
      fs.writeFileSync(path.join(record.workdir, 'console.log'), '[    0.000000] Linux version\n');
      const read = vi.fn();

      const stop = await runtime().output(JOB, read);
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      expect(stop).toBeInstanceOf(Function);
      stop?.();

      expect(read.mock.calls).toEqual([['stdout', '[    0.000000] Linux version\n']]);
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
