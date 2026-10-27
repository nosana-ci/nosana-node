import {
  spawn as nodeSpawn,
  execFile,
  type ChildProcess,
  type SpawnOptions,
} from 'child_process';
import { once } from 'events';
import { closeSync, openSync } from 'fs';
import net from 'net';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import type { VmSpec } from './VmSpec.js';
import { buildQemuArgs, type PortForward } from './buildQemuArgs.js';
import { buildCloudInitSeed, type CloudInitOptions } from './buildCloudInit.js';
import { QmpClient } from './QmpClient.js';
import { CidRegistry, isPidAlive as defaultIsPidAlive } from './CidRegistry.js';
import { VmStateManager } from './VmStateManager.js';
import { lockVmImage } from './vmImageResolver.js';
import { sleep, waitAtMost } from './util.js';

const execFileAsync = promisify(execFile);

const MiB = 1024 * 1024;
/** Disk kept free on workRoot when auto-sizing: at least this, or 10% of the fs. */
const DEFAULT_DISK_RESERVE_MIB = 10 * 1024;
const DISK_RESERVE_FRACTION = 0.1;

/**
 * The host vsock port a VM's guest bridges its `host.sock` to is this plus the
 * VM's guest CID, so co-tenant VMs (distinct CIDs) never share a listener.
 */
export const HOST_VSOCK_PORT_BASE = 9500;
/** The guest port the job runtime serves its API on, forwarded to a host port. */
export const JOB_RUNTIME_GUEST_PORT = 8080;

/** Work dirs are `<workRoot>/nosana-vm-<random>`. */
const WORK_DIR_PREFIX = 'nosana-vm-';
/** The VM's serial console, as VmStateManager keeps it in the work dir. */
export const VM_CONSOLE_LOG = 'console.log';

/** Spawn a process (qemu, socat). Injectable so tests don't launch a real hypervisor. */
export type SpawnLike = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;
/** Run a process to completion (qemu-img, the ISO tool). Injectable for tests. */
export type RunLike = (command: string, args: string[]) => Promise<void>;
/** Filesystem capacity (MiB) of the volume holding a directory. */
export interface FsCapacity {
  freeMiB: number;
  totalMiB: number;
}
/** Probe a directory's filesystem capacity. Injectable for tests. */
export type FreeSpaceLike = (dir: string) => Promise<FsCapacity>;

/** Real free/total via fs.statfs, in MiB (bavail = space usable without root). */
async function statfsCapacity(dir: string): Promise<FsCapacity> {
  const s = await fs.statfs(dir);
  return {
    freeMiB: Math.floor((s.bavail * s.bsize) / MiB),
    totalMiB: Math.floor((s.blocks * s.bsize) / MiB),
  };
}

/**
 * A running VM as the node records it, so a later node process can find it
 * again ({@link Hypervisor.attach}). Plain data: QEMU and the bridge run
 * detached from the process that booted them.
 */
export interface VmRecord {
  /** The VM's work dir (overlay, sockets, logs). */
  workdir: string;
  qemuPid: number;
  /** The host `socat` bridging the guest's vsock connections to {@link hostSocket}. */
  bridgePid: number;
  /** The VM's vsock guest CID. */
  cid: number;
  /** The host vsock port the guest connects out to (`HOST_VSOCK_PORT_BASE + cid`). */
  hostPort: number;
  /** The host port forwarded to the job runtime's API in the guest (8080). */
  apiHostPort: number;
  /** Every host→guest port forward, the job API's included. */
  ports: PortForward[];
  /** The base image the overlay is over. */
  imagePath: string;
  /** The node-served unix socket the bridge connects to (the job dir's `host.sock`). */
  hostSocket: string;
  /** Host PCI addresses of the GPUs passed through (VFIO). */
  gpus: string[];
}

export interface BootOptions {
  /** Resolved local path of the base image. */
  imagePath: string;
  /** The node-served unix socket the guest's `host.sock` is bridged to. */
  hostSocket: string;
  /** What cloud-init writes into the guest; the host vsock port is filled in at boot. */
  cloudInit: Omit<CloudInitOptions, 'hostVsockPort'>;
  /** Optional progress logger, called at each boot step. */
  log?: (message: string) => void;
}

/** A VM this process booted or attached to. */
export interface VmInstance {
  /** What to store to {@link Hypervisor.attach} again; updated when attach re-spawns the bridge. */
  readonly record: VmRecord;
  readonly qmp: QmpClient;
  /** Resolves when QEMU has exited: its exit code when this process spawned it, else null. */
  waitForExit(): Promise<number | null>;
  /** Graceful guest power-down (ACPI). */
  shutdown(): Promise<void>;
  /** Kill QEMU and the bridge, wait for QEMU to be reaped, free its GPUs and CID, remove the work dir. */
  destroy(): Promise<void>;
}

export interface Hypervisor {
  boot(spec: VmSpec, opts: BootOptions): Promise<VmInstance>;
  attach(record: VmRecord): Promise<VmInstance>;
  /**
   * Free what a VM whose QEMU is no longer running left behind: its bridge,
   * its CID lock, its GPUs and its work dir. Refuses a VM that runs.
   */
  release(record: VmRecord): Promise<void>;
}

/** {@link Hypervisor.attach} found no QEMU of this record running. */
export class VmNotRunningError extends Error {
  constructor(readonly record: VmRecord) {
    super(`VM ${record.workdir} is not running (QEMU pid ${record.qemuPid})`);
  }
}

export interface QemuHypervisorOptions {
  spawn?: SpawnLike;
  run?: RunLike;
  /** Connect the QMP control socket (default: real, with retry). */
  connectQmp?: (socketPath: string) => Promise<QmpClient>;
  /** Connect the serial console socket (default: real, with retry). */
  connectSerial?: (socketPath: string) => Promise<net.Socket>;
  qemuBinary?: string;
  qemuImgBinary?: string;
  /** Build the seed-ISO command; defaults to genisoimage. */
  isoCommand?: (dir: string, output: string) => [string, string[]];
  accel?: string;
  workRoot?: string;
  connectRetries?: number;
  connectDelayMs?: number;
  /** Delay between retries while the VFIO GPU is still held (default 10s). */
  gpuBusyRetryDelayMs?: number;
  /** Allocate a free host port for a forward (default: OS-assigned). */
  allocatePort?: () => Promise<number>;
  /** Host PCI addresses of GPUs available for VFIO passthrough to VMs. */
  vfioGpus?: string[];
  /**
   * Probe filesystem capacity for disk auto-sizing (default: fs.statfs on
   * workRoot). Injectable so the auto-size logic is unit-testable.
   */
  freeSpace?: FreeSpaceLike;
  /**
   * MiB to keep free on workRoot's filesystem when auto-growing an unsized disk.
   * Default: max(10 GiB, 10% of the filesystem). The node sets this from
   * `VM_HOST_RESERVE_DISK`. Ignored when {@link diskCapacityMiB} is set.
   */
  diskReserveMiB?: number;
  /**
   * The node's disk budget (MiB), from `--disk` / `VM_NODE_DISK`. When set it
   * is both the default for an unsized disk (capped by the space actually free)
   * and the hard ceiling for an explicit `disk` request — the qcow2 virtual
   * size is a limit the guest cannot write past, so several nodes can split one
   * disk. Undefined ⇒ no budget: an unsized disk grows to fill the filesystem
   * and explicit `disk` is uncapped.
   */
  diskCapacityMiB?: number;
  /** NUMA node per passthrough GPU (BDF → node); pins a GPU VM to its GPU's socket. */
  gpuNumaByBdf?: Record<string, number>;
  /** Explicit NUMA node to pin every VM to (from `VM_NUMA_NODE`); wins over the GPU's. */
  numaNode?: number;
  /** Binary used to pin a VM to a NUMA node (default: 'numactl'). */
  numactlBinary?: string;
  /**
   * OVMF/UEFI firmware. Used (as `-bios`) only when a VM is passed GPUs — the
   * q35 default (SeaBIOS) can't place several large 64-bit GPU BARs, so only ~2
   * of N GPUs come up. Absent ⇒ default firmware.
   */
  uefiBios?: string;
  /** Bridge tool for the vsock channel (default: 'socat'). */
  socatBinary?: string;
  /** Lowest guest CID handed to a VM; CIDs 0–2 are reserved (default 3). */
  baseCid?: number;
  /**
   * Directory of the host-global vsock CID lock registry. Guest CIDs (and the
   * host ports derived from them) are host-scoped, so co-tenant node processes
   * coordinate through lockfiles here rather than per-process memory. Default:
   * a shared runtime dir every equally-privileged node resolves identically
   * (see {@link CidRegistry}); override for tests.
   */
  cidLockDir?: string;
  /** Liveness probe for PIDs (tests). */
  isPidAlive?: (pid: number) => boolean;
  /**
   * Read a PID's command line, used to tell a recorded process from a recycled
   * PID (default: Linux procfs; tests inject).
   */
  pidCommand?: (pid: number) => Promise<string | undefined>;
  /** Signal a process (a negative pid: its process group). Injectable for tests. */
  killPid?: (pid: number, signal: NodeJS.Signals) => void;
}

function defaultIsoCommand(dir: string, output: string): [string, string[]] {
  return [
    'genisoimage',
    [
      '-output', output,
      '-volid', 'cidata',
      '-joliet', '-rock',
      path.join(dir, 'user-data'),
      path.join(dir, 'meta-data'),
    ],
  ];
}

async function connectWithRetry<T>(
  attempt: () => Promise<T>,
  retries: number,
  delayMs: number,
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      return await attempt();
    } catch (error) {
      lastError = error;
      await sleep(delayMs);
    }
  }
  throw lastError;
}

function connectUnixSocket(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

/** Ask the OS for a free TCP port by binding to 0 and releasing it. */
function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Boot attempts per VM when the kernel reports our vsock CID/port or a host port taken. */
const MAX_BOOT_ATTEMPTS = 3;

/** Boot retries, 10s apart by default, while the GPU is still held by a previous VM. */
const MAX_GPU_BUSY_RETRIES = 9;

/**
 * How long to wait for a SIGKILLed QEMU to be reaped before freeing its GPU.
 *
 * A dying QEMU keeps its VFIO device file open for seconds after the signal
 * (≈7s observed) while the kernel tears the guest down. Booting another VM on
 * that GPU inside the window hits a kernel bug (6.17 VFIO cdev bind): the
 * refused bind overwrites the holder's KVM pointer, so the holder's VM
 * reference is never dropped and the VM leaks until reboot. Only a reaped
 * QEMU is guaranteed to have closed the device.
 */
const QEMU_REAP_TIMEOUT_MS = 120_000;
const REAP_POLL_MS = 250;

/** Bytes of a process log kept for a boot failure's message. */
const LOG_TAIL_BYTES = 8192;

/**
 * Did QEMU fail to bind the passed-through GPU to its iommufd because the
 * device is still open? VFIO's cdev path refuses a second open. Waiting for the
 * previous QEMU to be reaped (QEMU_REAP_TIMEOUT_MS) should make this
 * unreachable; if it still happens, the refused bind has already stranded the
 * holder's VM, so it is logged loudly and the boot retried.
 */
function isGpuStillHeld(error: unknown): boolean {
  return (
    error instanceof QemuExitedError &&
    /vfio .*error bind device fd=\d+ to iommufd=\d+: Invalid argument/i.test(
      error.outputTail,
    )
  );
}

/** The last {@link LOG_TAIL_BYTES} of a log file, or '' when unreadable. */
async function readTail(file: string): Promise<string> {
  try {
    return (await fs.readFile(file, 'utf8')).slice(-LOG_TAIL_BYTES);
  } catch {
    return '';
  }
}

/** QEMU exited before the boot finished connecting to it. */
class QemuExitedError extends Error {
  constructor(
    exitCode: number | null,
    signal: string | null,
    readonly outputTail: string,
  ) {
    super(
      `QEMU exited during boot (${
        signal ? `signal ${signal}` : `code ${exitCode}`
      }).${
        outputTail.trim()
          ? `\n${outputTail.trim()}`
          : ' No QEMU output was captured.'
      }`,
    );
  }
}

/** The vsock bridge died before the boot completed (bind failure). */
class BridgeExitedError extends Error {
  constructor(readonly outputTail: string) {
    super(
      'vsock host bridge exited during boot' +
        (outputTail ? `: ${outputTail.trim()}` : ''),
    );
  }
}

/**
 * Did a boot failure mean our vsock CID (QEMU) or host vsock port (socat) is
 * already taken on the host? The kernel is the final arbiter of both, so this
 * is retriable with a fresh CID even when the lock registry believed it free
 * (an unregistered vsock user, or a lost reclaim race).
 */
function isVsockCollision(error: unknown): boolean {
  if (error instanceof QemuExitedError) {
    return /unable to set guest cid/i.test(error.outputTail);
  }
  if (error instanceof BridgeExitedError) {
    return /address already in use/i.test(error.outputTail);
  }
  return false;
}

/**
 * Did QEMU fail to bind a forwarded host port? A port is allocated free and
 * released before QEMU binds it, so another process can take it in between:
 * retriable with a fresh port.
 */
function isHostPortCollision(error: unknown): boolean {
  return (
    error instanceof QemuExitedError &&
    /could not set up host forwarding rule/i.test(error.outputTail)
  );
}

/** Read a PID's command line (Linux procfs); undefined when unknowable. */
async function procCmdline(pid: number): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
    return raw.replaceAll('\0', ' ');
  } catch {
    return undefined;
  }
}

/** Resolves with a child's exit code once it has exited (been reaped). */
function childExit(child: ChildProcess): Promise<number | null> {
  return child.exitCode != null || child.signalCode != null
    ? Promise.resolve(child.exitCode)
    : once(child, 'exit').then(([code]) => code as number | null);
}

/**
 * Remove a VM work dir. Refuses anything not named like one, so a bad record
 * can never point it elsewhere.
 */
export async function removeWorkDir(workdir: string): Promise<void> {
  if (!path.basename(workdir).startsWith(WORK_DIR_PREFIX)) {
    throw new Error(`not a VM work dir: ${workdir}`);
  }
  await fs.rm(workdir, { recursive: true, force: true });
}

/**
 * Boots VMs with QEMU. The flow per boot: create a qcow2 overlay over the
 * (immutable) base image, write the cloud-init seed ISO, spawn `qemu-system`
 * with {@link buildQemuArgs} and the host `socat` bridge for the guest's
 * `host.sock`, then connect the QMP control socket and the serial console
 * socket. QEMU and the bridge are spawned detached (own session, output to
 * files in the work dir), so they outlive the node process; the
 * {@link VmRecord} a boot returns is how a later process attaches to them.
 * External binaries (qemu, qemu-img, the ISO tool, socat) and the socket
 * connects are injectable, so the orchestration is unit-testable without a
 * hypervisor.
 */
export class QemuHypervisor implements Hypervisor {
  private readonly spawn: SpawnLike;
  private readonly run: RunLike;
  private readonly connectQmp: (socketPath: string) => Promise<QmpClient>;
  private readonly connectSerial: (socketPath: string) => Promise<net.Socket>;
  private readonly qemuBinary: string;
  private readonly qemuImgBinary: string;
  private readonly isoCommand: (dir: string, output: string) => [string, string[]];
  private readonly accel: string;
  private readonly workRoot: string;
  private readonly connectRetries: number;
  private readonly connectDelayMs: number;
  private readonly gpuBusyRetryDelayMs: number;
  private readonly allocatePort: () => Promise<number>;
  private readonly vfioGpus: string[];
  private readonly freeSpace: FreeSpaceLike;
  private readonly diskReserveMiB?: number;
  private readonly diskCapacityMiB?: number;
  private readonly gpuNumaByBdf: Record<string, number>;
  private readonly numaNode?: number;
  private readonly numactlBinary: string;
  private readonly gpusInUse = new Set<string>();
  private readonly uefiBios?: string;
  private readonly socatBinary: string;
  private readonly cids: CidRegistry;
  /** CIDs the kernel reported taken despite a free lock — skip while we live. */
  private readonly badCids = new Set<number>();
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly pidCommand: (pid: number) => Promise<string | undefined>;
  private readonly killPid: (pid: number, signal: NodeJS.Signals) => void;

  constructor(opts: QemuHypervisorOptions = {}) {
    this.spawn = opts.spawn ?? nodeSpawn;
    this.run =
      opts.run ??
      (async (command, args) => {
        await execFileAsync(command, args);
      });
    this.qemuBinary = opts.qemuBinary ?? 'qemu-system-x86_64';
    this.qemuImgBinary = opts.qemuImgBinary ?? 'qemu-img';
    this.isoCommand = opts.isoCommand ?? defaultIsoCommand;
    this.accel = opts.accel ?? 'kvm';
    this.workRoot = opts.workRoot ?? os.tmpdir();
    this.connectRetries = opts.connectRetries ?? 50;
    this.connectDelayMs = opts.connectDelayMs ?? 100;
    this.gpuBusyRetryDelayMs = opts.gpuBusyRetryDelayMs ?? 10_000;
    this.allocatePort = opts.allocatePort ?? allocateFreePort;
    this.vfioGpus = opts.vfioGpus ?? [];
    this.freeSpace = opts.freeSpace ?? statfsCapacity;
    this.diskReserveMiB = opts.diskReserveMiB;
    this.diskCapacityMiB = opts.diskCapacityMiB;
    this.gpuNumaByBdf = opts.gpuNumaByBdf ?? {};
    this.numaNode = opts.numaNode;
    this.numactlBinary = opts.numactlBinary ?? 'numactl';
    this.uefiBios = opts.uefiBios;
    this.socatBinary = opts.socatBinary ?? 'socat';
    this.cids = new CidRegistry({
      dir: opts.cidLockDir,
      baseCid: opts.baseCid,
      isPidAlive: opts.isPidAlive,
    });
    this.isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
    this.pidCommand = opts.pidCommand ?? procCmdline;
    this.killPid = opts.killPid ?? ((pid, signal) => process.kill(pid, signal));

    this.connectQmp =
      opts.connectQmp ??
      ((socketPath) =>
        connectWithRetry(
          async () => {
            const client = new QmpClient();
            await client.connect(socketPath);
            return client;
          },
          this.connectRetries,
          this.connectDelayMs,
        ));
    this.connectSerial =
      opts.connectSerial ??
      ((socketPath) =>
        connectWithRetry(
          () => connectUnixSocket(socketPath),
          this.connectRetries,
          this.connectDelayMs,
        ));
  }

  async boot(spec: VmSpec, opts: BootOptions): Promise<VmInstance> {
    // Reserve the GPU first so a gpu:true request fails fast (before any IO) if
    // none are free; release it if the rest of the boot then fails.
    const gpus = this.allocateGpus(spec);
    try {
      const firstAttemptAt = Date.now();
      let gpuBusyRetries = 0;
      for (let attempt = 1; ; attempt++) {
        // Reserve a host-globally-unique vsock CID: co-tenant node processes
        // coordinate through the lock registry, so their VMs never collide on
        // a guest CID — nor, since the host port is base+cid, on a bridge.
        const cid = await this.cids.claim((c) => this.badCids.has(c));
        try {
          return await this.bootOnce(spec, opts, gpus, cid);
        } catch (error) {
          await this.cids.release(cid);
          if (attempt < MAX_BOOT_ATTEMPTS && isVsockCollision(error)) {
            this.badCids.add(cid);
            opts.log?.(
              `vsock CID ${cid} is taken on the host; retrying with a fresh CID`,
            );
            continue;
          }
          if (attempt < MAX_BOOT_ATTEMPTS && isHostPortCollision(error)) {
            opts.log?.('A forwarded host port was taken; retrying with a fresh port');
            continue;
          }
          if (isGpuStillHeld(error) && gpuBusyRetries < MAX_GPU_BUSY_RETRIES) {
            gpuBusyRetries++;
            // Logged per attempt, with the elapsed time, so the log records
            // how long the previous VM kept the GPU after its QEMU exited.
            opts.log?.(
              `GPU ${gpus.join(',')} is still held by a previous VM ` +
                `(${Math.round((Date.now() - firstAttemptAt) / 1000)}s since first attempt); ` +
                `retry ${gpuBusyRetries}/${MAX_GPU_BUSY_RETRIES} in ${Math.round(this.gpuBusyRetryDelayMs / 1000)}s`,
            );
            await sleep(this.gpuBusyRetryDelayMs);
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      this.releaseGpus(gpus);
      throw error;
    }
  }

  private async bootOnce(
    spec: VmSpec,
    opts: BootOptions,
    gpus: string[],
    cid: number,
  ): Promise<VmInstance> {
    const hostPort = HOST_VSOCK_PORT_BASE + cid;
    const dir = await fs.mkdtemp(path.join(this.workRoot, WORK_DIR_PREFIX));
    let child: ChildProcess | undefined;
    let bridge: ChildProcess | undefined;
    try {
      const overlay = path.join(dir, 'overlay.qcow2');
      const seedIso = path.join(dir, 'seed.iso');
      const qmpSocket = path.join(dir, 'qmp.sock');
      const serialSocket = path.join(dir, 'serial.sock');
      const qemuLog = path.join(dir, 'qemu.log');

      opts.log?.('Creating disk overlay');
      // 1. qcow2 overlay over the immutable base image, under the image's lock
      // so the image cache sweep never deletes it between our resolve and the
      // overlay naming it. A base image whose lock cannot be written (a local
      // image in a read-only dir) is used unlocked.
      const releaseImage = await lockVmImage(opts.imagePath).catch(() => undefined);
      try {
        await this.run(this.qemuImgBinary, [
          'create', '-f', 'qcow2', '-F', 'qcow2', '-b', opts.imagePath, overlay,
        ]);
      } finally {
        await releaseImage?.();
      }
      const requestedDiskMiB = spec.diskMiB ?? (await this.resolveAutoDiskMiB());
      const diskMiB = this.capDiskMiB(requestedDiskMiB, spec.diskMiB, opts.log);
      if (diskMiB) {
        try {
          await this.run(this.qemuImgBinary, ['resize', overlay, `${diskMiB}M`]);
        } catch (error) {
          // An auto-size target below the image's virtual size makes qemu-img
          // refuse to shrink — a safe no-op — so keep the base size and boot on.
          // An explicit spec.diskMiB is the caller's call: let its failure surface.
          if (spec.diskMiB) throw error;
          opts.log?.(
            `Disk auto-resize skipped (${(error as Error).message}); using image size`,
          );
        }
      }

      opts.log?.('Building cloud-init seed');
      // 2. cloud-init NoCloud seed ISO: the guest's job dir.
      const { userData, metaData } = buildCloudInitSeed({
        ...opts.cloudInit,
        hostVsockPort: hostPort,
      });
      await fs.writeFile(path.join(dir, 'user-data'), userData);
      await fs.writeFile(path.join(dir, 'meta-data'), metaData);
      const [isoCmd, isoArgs] = this.isoCommand(dir, seedIso);
      await this.run(isoCmd, isoArgs);

      opts.log?.('Starting QEMU');
      // 3. allocate a host port for the job API and each exposed port, then
      // spawn QEMU.
      const apiHostPort = await this.allocatePort();
      const ports: PortForward[] = [
        { hostPort: apiHostPort, guestPort: JOB_RUNTIME_GUEST_PORT },
        ...(await Promise.all(
          spec.expose
            .filter((guestPort) => guestPort !== JOB_RUNTIME_GUEST_PORT)
            .map(async (guestPort) => ({
              hostPort: await this.allocatePort(),
              guestPort,
            })),
        )),
      ];
      const args = buildQemuArgs(
        spec,
        { overlay, seedIso, qmpSocket, serialSocket },
        {
          accel: this.accel,
          portForwards: ports,
          vfioDevices: gpus,
          guestCid: cid,
          biosPath: this.uefiBios,
        },
      );
      // Log the full QEMU argv so a boot that "succeeds" but behaves wrong (e.g.
      // only some passed-through GPUs initialise) can be diagnosed against the
      // exact command emitted.
      opts.log?.(`QEMU args: ${args.join(' ')}`);
      // Pin cores+memory to a NUMA node when a node is in play: an explicit
      // VM_NUMA_NODE wins, else the passed-through GPU's node — so GPU
      // passthrough is NUMA-local on multi-socket hosts. No node ⇒ plain spawn.
      // numactl execs QEMU, so the pid is QEMU's either way.
      const numaNode = this.numaNode ?? (gpus[0] ? this.gpuNumaByBdf[gpus[0]] : undefined);
      if (numaNode !== undefined) opts.log?.(`Pinning to NUMA node ${numaNode}`);
      const qemu = child =
        numaNode !== undefined
          ? this.spawnDetached(
              this.numactlBinary,
              [
                `--cpunodebind=${numaNode}`,
                `--membind=${numaNode}`,
                this.qemuBinary,
                ...args,
              ],
              qemuLog,
            )
          : this.spawnDetached(this.qemuBinary, args, qemuLog);

      // Watch for an early exit. If QEMU dies during launch (a VFIO/GPU
      // failure, a memlock or NUMA-membind allocation failure, a guest-cid
      // collision the kernel arbitrated, …) the reason is in its log; surface
      // it if QEMU exits before we finish connecting, rather than an opaque
      // QMP `ECONNREFUSED` ~5s later.
      const qemuEarlyExit = new Promise<never>((_, reject) => {
        qemu.once('error', (err: Error) =>
          reject(new Error(`QEMU failed to start: ${err.message}`)),
        );
        qemu.once('exit', (code: number | null, signal: string | null) => {
          void readTail(qemuLog).then((tail) =>
            reject(new QemuExitedError(code, signal, tail)),
          );
        });
      });
      // A normal end-of-VM exit rejects this too; keep it from ever surfacing as
      // an unhandled rejection once the boot has moved past this race.
      qemuEarlyExit.catch(() => undefined);

      // 4. bridge the guest's vsock connections to the node's host.sock. socat
      // binds its VSOCK listener at once; the UNIX-CONNECT happens per
      // connection, so this never blocks the boot.
      opts.log?.('Bridging vsock host channel');
      bridge = this.spawnBridge(dir, hostPort, opts.hostSocket);
      bridge.on('error', (err) =>
        opts.log?.(`vsock host bridge error: ${err.message}`),
      );

      opts.log?.('Connecting to the VM');
      // 5. connect the control + console sockets (they appear once QEMU is up).
      const [qmp, serial] = await Promise.race([
        Promise.all([
          this.connectQmp(qmpSocket),
          this.connectSerial(serialSocket),
        ]),
        qemuEarlyExit,
      ]);

      // socat binds its VSOCK listener at spawn, so by the time QEMU is
      // connectable a bind failure has long surfaced as an exit: catch it here
      // rather than shipping a VM whose host channel would hang up requests.
      if (bridge.pid === undefined || bridge.exitCode != null || bridge.signalCode != null) {
        qmp.close();
        serial.destroy();
        throw new BridgeExitedError(await readTail(path.join(dir, 'bridge.log')));
      }
      if (qemu.pid === undefined) throw new Error('QEMU has no pid');

      // The CID is QEMU's from here on: its lock lives as long as the VM, not
      // as long as this node process.
      await this.cids.transfer(cid, qemu.pid);
      const record: VmRecord = {
        workdir: dir,
        qemuPid: qemu.pid,
        bridgePid: bridge.pid,
        cid,
        hostPort,
        apiHostPort,
        ports,
        imagePath: opts.imagePath,
        hostSocket: opts.hostSocket,
        gpus,
      };
      return this.instance(record, qmp, serial, qemu);
    } catch (error) {
      // Reap everything this attempt spawned: a boot failure must not leave a
      // QEMU or a socat bridge holding host-global vsock resources.
      if (bridge?.pid !== undefined) this.killGroup(bridge.pid);
      if (child?.pid !== undefined) this.kill(child.pid);
      // A retry (or the caller's next boot) reuses this GPU: wait until the
      // killed QEMU has released it (see QEMU_REAP_TIMEOUT_MS).
      if (child?.pid !== undefined) {
        await waitAtMost(childExit(child), QEMU_REAP_TIMEOUT_MS);
      }
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Take a VM a previous node process booted over again: its QEMU must be
   * running with a command line naming the record's work dir (a recycled pid
   * is not it), else {@link VmNotRunningError}. Reconnects QMP and the
   * console, and re-spawns the host bridge when it is gone; the instance's
   * record carries the new bridge pid then.
   */
  async attach(record: VmRecord): Promise<VmInstance> {
    if (!(await this.isRunning(record.qemuPid, `${record.workdir}/`))) {
      throw new VmNotRunningError(record);
    }
    for (const gpu of record.gpus) this.gpusInUse.add(gpu);
    try {
      const [qmp, serial] = await Promise.all([
        this.connectQmp(path.join(record.workdir, 'qmp.sock')),
        this.connectSerial(path.join(record.workdir, 'serial.sock')),
      ]);
      let { bridgePid } = record;
      if (!(await this.isRunning(bridgePid, `VSOCK-LISTEN:${record.hostPort},`))) {
        const bridge = this.spawnBridge(
          record.workdir,
          record.hostPort,
          record.hostSocket,
        );
        bridge.on('error', () => undefined);
        if (bridge.pid === undefined) {
          qmp.close();
          serial.destroy();
          throw new Error('vsock host bridge failed to start');
        }
        bridgePid = bridge.pid;
      }
      return this.instance({ ...record, bridgePid }, qmp, serial);
    } catch (error) {
      this.releaseGpus(record.gpus);
      throw error;
    }
  }

  /**
   * Free what a VM whose QEMU has gone left (killed, crashed, the guest
   * powered off): its bridge, which would otherwise keep the CID's host vsock
   * port bound, when its pid still is that bridge (a recycled pid is left
   * alone); its CID lock, when the dead QEMU still owns it; its GPUs in this
   * process's pool; and its work dir. A VM still running is refused: destroy
   * it through {@link attach}.
   */
  async release(record: VmRecord): Promise<void> {
    if (await this.isRunning(record.qemuPid, `${record.workdir}/`)) {
      throw new Error(`VM ${record.workdir} is still running (QEMU pid ${record.qemuPid})`);
    }
    if (await this.isRunning(record.bridgePid, `VSOCK-LISTEN:${record.hostPort},`)) {
      this.killGroup(record.bridgePid);
    }
    await this.cids.release(record.cid, record.qemuPid);
    this.releaseGpus(record.gpus);
    await removeWorkDir(record.workdir);
  }

  private instance(
    record: VmRecord,
    qmp: QmpClient,
    serial: net.Socket,
    child?: ChildProcess,
  ): VmInstance {
    const consoleLog = new VmStateManager(
      serial,
      path.join(record.workdir, VM_CONSOLE_LOG),
    );
    consoleLog.start();
    return new QemuVmInstance(record, qmp, consoleLog, child, {
      isPidAlive: this.isPidAlive,
      kill: (pid) => this.kill(pid),
      killGroup: (pid) => this.killGroup(pid),
      release: async () => {
        this.releaseGpus(record.gpus);
        await this.cids.release(record.cid, record.qemuPid);
      },
    });
  }

  /** Is `pid` alive with `marker` in its command line? */
  private async isRunning(pid: number, marker: string): Promise<boolean> {
    if (!this.isPidAlive(pid)) return false;
    return (await this.pidCommand(pid))?.includes(marker) ?? false;
  }

  /**
   * Spawn a process that outlives this one: its own session (`detached`, so
   * no signal to the node's process group or terminal reaches it), its output
   * appended to `logPath`, and not keeping this process's event loop alive.
   * The log is opened and closed synchronously so the child's 'error' event
   * cannot fire before the caller listens for it.
   */
  private spawnDetached(
    command: string,
    args: string[],
    logPath: string,
  ): ChildProcess {
    const fd = openSync(logPath, 'a');
    try {
      const child = this.spawn(command, args, {
        detached: true,
        stdio: ['ignore', fd, fd],
      });
      child.unref();
      return child;
    } finally {
      closeSync(fd);
    }
  }

  /** The host `socat` the guest's `host.sock` connections arrive through. */
  private spawnBridge(
    workdir: string,
    hostPort: number,
    hostSocket: string,
  ): ChildProcess {
    return this.spawnDetached(
      this.socatBinary,
      [`VSOCK-LISTEN:${hostPort},reuseaddr,fork`, `UNIX-CONNECT:${hostSocket}`],
      path.join(workdir, 'bridge.log'),
    );
  }

  private kill(pid: number): void {
    try {
      this.killPid(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }

  /** Kill a detached process with the children it forked (its process group). */
  private killGroup(pid: number): void {
    try {
      this.killPid(-pid, 'SIGKILL');
    } catch {
      this.kill(pid);
    }
  }

  /**
   * Reserve GPUs for a gpu:true spec from the configured VFIO pool, or [] when no
   * GPU is requested. Attaches the WHOLE free pool — every vfio GPU the node was
   * given via `--gpu` / `VM_VFIO_GPUS` — so a VM gets all selected GPUs, not just
   * the first. Throws if a GPU is requested but none are free.
   */
  private allocateGpus(spec: VmSpec): string[] {
    if (!spec.gpu) return [];
    const free = this.vfioGpus.filter((gpu) => !this.gpusInUse.has(gpu));
    if (free.length === 0) {
      throw new Error('a GPU VM was requested but none are available for VFIO passthrough');
    }
    for (const gpu of free) this.gpusInUse.add(gpu);
    return free;
  }

  private releaseGpus(gpus: string[]): void {
    for (const gpu of gpus) this.gpusInUse.delete(gpu);
  }

  /**
   * Size an unsized disk. With a node disk budget ({@link diskCapacityMiB}),
   * use that budget — bounded by the space actually free, so the overlay is never
   * sized past what the filesystem can ever hold. Without one, grow to fill the
   * filesystem minus a host buffer. The qcow2 overlay is thin, so this is a write
   * ceiling, not an upfront allocation; probing at boot means a second VM sees the
   * disk the first one already left. Returns undefined to leave the overlay at the
   * base image's size (probe failed, or nothing free to claim).
   */
  private async resolveAutoDiskMiB(): Promise<number | undefined> {
    let capacity: FsCapacity;
    try {
      capacity = await this.freeSpace(this.workRoot);
    } catch {
      return undefined;
    }
    if (this.diskCapacityMiB !== undefined) {
      const target = Math.min(this.diskCapacityMiB, capacity.freeMiB);
      return target > 0 ? target : undefined;
    }
    const reserveMiB =
      this.diskReserveMiB ??
      Math.max(
        DEFAULT_DISK_RESERVE_MIB,
        Math.floor(capacity.totalMiB * DISK_RESERVE_FRACTION),
      );
    const target = capacity.freeMiB - reserveMiB;
    return target > 0 ? target : undefined;
  }

  /**
   * Clamp a disk size to the node's disk budget ({@link diskCapacityMiB}). The
   * budget caps an explicit `disk` request too, not just auto-growth, since the
   * qcow2 virtual size is a limit the guest cannot write past. Logs when it
   * overrides an explicit request.
   */
  private capDiskMiB(
    requested: number | undefined,
    explicit: number | undefined,
    log?: (message: string) => void,
  ): number | undefined {
    if (requested === undefined || this.diskCapacityMiB === undefined) {
      return requested;
    }
    if (requested <= this.diskCapacityMiB) return requested;
    if (explicit !== undefined) {
      log?.(
        `Requested disk ${explicit} MiB exceeds node budget ${this.diskCapacityMiB} MiB; capping`,
      );
    }
    return this.diskCapacityMiB;
  }
}

interface InstanceDeps {
  isPidAlive: (pid: number) => boolean;
  kill: (pid: number) => void;
  killGroup: (pid: number) => void;
  /** Free the VM's GPUs and CID; called once QEMU is reaped. */
  release: () => Promise<void>;
}

class QemuVmInstance implements VmInstance {
  private exit?: Promise<number | null>;

  constructor(
    readonly record: VmRecord,
    readonly qmp: QmpClient,
    private readonly consoleLog: VmStateManager,
    /** QEMU's ChildProcess when this process spawned it; absent after attach. */
    private readonly child: ChildProcess | undefined,
    private readonly deps: InstanceDeps,
  ) {}

  waitForExit(): Promise<number | null> {
    return (this.exit ??= this.child
      ? childExit(this.child)
      : this.pollExit());
  }

  /** A QEMU this process did not spawn: poll its pid until it is gone. */
  private async pollExit(): Promise<null> {
    while (this.deps.isPidAlive(this.record.qemuPid)) await sleep(REAP_POLL_MS);
    return null;
  }

  async shutdown(): Promise<void> {
    try {
      await this.qmp.execute('system_powerdown');
    } catch {
      // best-effort; destroy() force-kills if this doesn't take
    }
  }

  async destroy(): Promise<void> {
    this.qmp.close();
    this.consoleLog.stop();
    this.deps.killGroup(this.record.bridgePid);
    this.deps.kill(this.record.qemuPid);
    // Release the GPU + CID reservations only once QEMU has been reaped, not
    // merely signalled: a still-dying QEMU holds the VFIO device (and CID), and
    // the next VM booting on that GPU would strand this VM (see
    // QEMU_REAP_TIMEOUT_MS). If QEMU outlives the wait, they stay reserved
    // until it does exit.
    await waitAtMost(
      this.waitForExit().then(() => this.deps.release()),
      QEMU_REAP_TIMEOUT_MS,
    );
    await removeWorkDir(this.record.workdir).catch(() => undefined);
  }
}
