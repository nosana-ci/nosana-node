import type { ChildProcess, SpawnOptions } from 'child_process';
import { EventEmitter } from 'events';
import { writeSync } from 'fs';
import fs from 'fs/promises';
import type net from 'net';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { afterAll, vi, type Mock } from 'vitest';

import type { BootOptions } from '../Hypervisor.js';
import type { KillLike } from '../processes.js';
import { QemuHypervisor } from '../QemuHypervisor.js';
import type { QemuHypervisorConfig, QemuHypervisorSystem } from '../QemuHypervisorConfig.js';
import { QmpClient } from '../QmpClient.js';
import type { VmSpec } from '../VmSpec.js';

export const spec: VmSpec = { vcpus: 1, memoryMiB: 512, gpus: [] };

/** {@link spec} with GPUs passed through. */
export function gpuSpec(gpus: string[]): VmSpec {
  return { ...spec, gpus };
}

/** A spawned process as FakeHost hands it out. */
export interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  unref: Mock<() => void>;
}

interface FakeProcess {
  cmd: string;
  child: FakeChild;
  isStubborn?: boolean;
}

interface FakeSpawn {
  command: string;
  args: string[];
  options: SpawnOptions;
  child: FakeChild;
}

type OnSpawn = (command: string, args: string[], options: SpawnOptions, child: FakeChild) => void;

/**
 * The host's processes as the hypervisor sees them through its seams: spawn,
 * liveness, command line, kill. A killed process exits asynchronously, like a
 * real one; a stubborn one is only reaped when the test says so.
 */
export class FakeHost {
  private nextPid = 1000;
  readonly procs = new Map<number, FakeProcess>();
  readonly spawns: FakeSpawn[] = [];
  /** Called for each spawn, to make a process fail the way the test needs. */
  onSpawn?: OnSpawn;

  spawn = (command: string, args: string[], options: SpawnOptions): ChildProcess => {
    const child: FakeChild = Object.assign(new EventEmitter(), {
      pid: this.nextPid++,
      exitCode: null,
      signalCode: null,
      unref: vi.fn<() => void>(),
    });
    this.procs.set(child.pid, { cmd: [command, ...args].join(' '), child });
    this.spawns.push({ command, args, options, child });
    this.onSpawn?.(command, args, options, child);
    return child as unknown as ChildProcess;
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
  killPid = vi.fn<KillLike>((pid) => {
    const proc = this.procs.get(Math.abs(pid));
    if (!proc) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    if (!proc.isStubborn) setImmediate(() => this.exit(Math.abs(pid), null, 'SIGKILL'));
  });

  /** Give a pid to another program, as the kernel does when it recycles one. */
  recyclePid(pid: number, cmd: string): void {
    this.process(pid).cmd = cmd;
  }

  /** Make a process survive SIGKILL until the test exits it: a dying QEMU. */
  makeStubborn(pid: number): void {
    this.process(pid).isStubborn = true;
  }

  qemus(): FakeSpawn[] {
    return this.spawns.filter(({ command, args }) =>
      [command, ...args].some((arg) => arg.includes('qemu-system')),
    );
  }

  bridges(): FakeSpawn[] {
    return this.spawns.filter(({ command }) => command === 'socat');
  }

  private process(pid: number): FakeProcess {
    const proc = this.procs.get(pid);
    if (!proc) throw new Error(`no fake process ${pid}`);
    return proc;
  }
}

/** A QMP client that answers every command without a QEMU behind it. */
export function qmpStub(): QmpClient {
  const qmp = new QmpClient();
  vi.spyOn(qmp, 'execute').mockResolvedValue({});
  vi.spyOn(qmp, 'close');
  return qmp;
}

/** A serial console connection with no QEMU behind it. */
export function serialStub(): net.Socket {
  return new PassThrough() as unknown as net.Socket;
}

/** A connector that resolves after `ms`, as a socket QEMU has yet to make. */
export function delayed<T>(make: () => T, ms = 25): () => Promise<T> {
  return async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return make();
  };
}

/** A connector whose socket never appears. */
export function never<T>(): () => Promise<T> {
  return () => new Promise<T>(() => undefined);
}

/** Make a spawned process write `output` to its log and exit with `code`. */
export function failWith(
  options: SpawnOptions,
  child: FakeChild,
  host: FakeHost,
  output: string,
  code = 1,
): void {
  writeSync(logFd(options), output);
  setImmediate(() => host.exit(child.pid, code));
}

/** The fd a detached process's output goes to. */
export function logFd(options: SpawnOptions): number {
  const { stdio } = options;
  if (!Array.isArray(stdio) || typeof stdio[1] !== 'number') {
    throw new Error('spawned without a log fd');
  }
  return stdio[1];
}

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
});

/** A fresh temp dir, removed after the spec file. */
export async function tempRoot(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

/**
 * A work root, a CID lock dir and a fake host, and `hv` to make hypervisors
 * over them: the defaults below, overridden per hypervisor.
 */
export async function harness(
  configOverrides: Partial<QemuHypervisorConfig> = {},
  systemOverrides: Partial<QemuHypervisorSystem> = {},
) {
  const root = await tempRoot('qemu-hv-');
  const workRoot = path.join(root, 'work');
  const cidLockDir = path.join(root, 'cids');
  await fs.mkdir(workRoot);
  const imagePath = path.join(root, 'golden-vm.qcow2');
  const host = new FakeHost();
  const runCalls: Array<[string, string[]]> = [];
  let nextPort = 50000;
  const config: QemuHypervisorConfig = { accel: 'tcg', workRoot, cidLockDir, ...configOverrides };
  const system: Partial<QemuHypervisorSystem> = {
    run: async (command, args) => {
      runCalls.push([command, args]);
    },
    spawn: host.spawn,
    connectQmp: async () => qmpStub(),
    connectSerial: async () => serialStub(),
    allocatePort: async () => nextPort++,
    freeSpace: async () => ({ freeMiB: 0, totalMiB: 0 }), // no auto disk resize
    discoverUefiBios: () => undefined,
    readPciNumaNode: () => undefined,
    bindGpusToVfio: async () => {
      // The host's GPUs are already on vfio-pci.
    },
    isPidAlive: host.isPidAlive,
    pidCommand: host.pidCommand,
    killPid: host.killPid,
    ...systemOverrides,
  };
  const bootOptions = (extra: Partial<BootOptions> = {}): BootOptions => ({
    imagePath,
    hostSocket: '/root/.nosana/jobs/Job111/host.sock',
    cloudInit: {
      seed: '{"version":1}',
      env: { JOB_ADDRESS: 'Job111', JOB_KIND: 'onchain' },
    },
    ...extra,
  });
  const hv = (
    moreConfig: Partial<QemuHypervisorConfig> = {},
    moreSystem: Partial<QemuHypervisorSystem> = {},
  ) => new QemuHypervisor({ ...config, ...moreConfig }, { ...system, ...moreSystem });
  return { host, runCalls, workRoot, cidLockDir, imagePath, bootOptions, hv };
}

/** The VM work dirs under a work root. */
export async function vmDirs(workRoot: string): Promise<string[]> {
  return (await fs.readdir(workRoot)).filter((name) => name.startsWith('nosana-vm-'));
}
