import type { ChildProcess } from 'child_process';
import fs from 'fs/promises';

import { buildCloudInitSeed, type CloudInitOptions } from './buildCloudInit.js';
import { buildQemuArgs } from './buildQemuArgs.js';
import { BridgeExitedError, QemuExitedError, readLogTail } from './bootErrors.js';
import type { CidRegistry } from './CidRegistry.js';
import { resolveAutoDiskMiB } from './diskSizing.js';
import { QEMU_REAP_TIMEOUT_MS } from './GpuPool.js';
import { ISO_BINARY, NUMA_TOOL, QEMU_BINARY, QEMU_IMG_BINARY } from './hostTools.js';
import type { BootOptions, VmRecord } from './Hypervisor.js';
import { lockVmImage } from './imageCache.js';
import {
  childExit,
  hasExited,
  killProcess,
  killProcessGroup,
  spawnDetached,
  type KillLike,
  type RunLike,
} from './processes.js';
import type { QemuHypervisorSystem, ResolvedQemuHypervisorConfig } from './QemuHypervisorConfig.js';
import { connectVmSockets, type VmConnection } from './sockets.js';
import { describeError, waitAtMost } from './util.js';
import type { VmSpec } from './VmSpec.js';
import { hostVsockPort, spawnBridge } from './vsockBridge.js';
import { makeWorkDir, type WorkDirPaths } from './workDirs.js';

/** What a boot attempt runs on: the hypervisor's config, host, CID registry and firmware. */
export interface BootContext {
  config: ResolvedQemuHypervisorConfig;
  system: QemuHypervisorSystem;
  cids: CidRegistry;
  /** The OVMF firmware a GPU VM boots; undefined: the default firmware. */
  biosPath?: string;
}

/** One boot attempt's inputs: the VM (its GPUs reserved for it) and the CID claimed for it. */
export interface BootRequest {
  spec: VmSpec;
  options: BootOptions;
  cid: number;
}

/** A booted VM: its record, its control and console connections, and its QEMU. */
export interface BootedVm extends VmConnection {
  record: VmRecord;
  qemu: ChildProcess;
}

/** The processes an attempt has spawned so far, reaped when it fails. */
interface SpawnedProcesses {
  qemu?: ChildProcess;
  bridge?: ChildProcess;
}

/** What QEMU is given besides the VM spec. */
interface QemuDevices {
  apiHostPort: number;
  cid: number;
}

type BootLog = BootOptions['log'];

/**
 * Boot a VM once: a disk overlay over the base image, the cloud-init seed, QEMU
 * and the host bridge spawned detached, then QMP and the console connected.
 * A failed attempt reaps what it spawned and removes its work dir.
 */
export async function bootAttempt(context: BootContext, request: BootRequest): Promise<BootedVm> {
  const { config, system, cids } = context;
  const { spec, options, cid } = request;
  const { hostSocket, cloudInit, log } = options;
  const hostPort = hostVsockPort(cid);
  const paths = await makeWorkDir(config.workRoot);
  const spawned: SpawnedProcesses = {};
  try {
    await createDisk(context, request, paths.overlay);
    await writeSeedIso(system.run, paths, { ...cloudInit, hostVsockPort: hostPort }, log);
    log?.('Starting QEMU');
    const apiHostPort = await system.allocatePort();
    const qemu = spawnQemu(context, spec, paths, { apiHostPort, cid }, log);
    spawned.qemu = qemu;
    const qemuEarlyExit = watchForEarlyExit(qemu, paths.qemuLog);
    const bridge = startBridge(system, paths, hostPort, hostSocket, log);
    spawned.bridge = bridge;
    const connection = await connectVm(system, paths, qemuEarlyExit, log);
    const bridgePid = await assertBridgeRunning(bridge, connection, paths.bridgeLog);
    if (qemu.pid === undefined) throw new Error('QEMU has no pid');
    // The CID is QEMU's from here on: its lock lives as long as the VM, not as
    // long as this node process.
    await cids.transfer(cid, qemu.pid);
    const { workdir } = paths;
    const { gpus } = spec;
    const record = { workdir, qemuPid: qemu.pid, bridgePid, cid, apiHostPort, hostSocket, gpus };
    return { ...connection, record, qemu };
  } catch (error) {
    await reapAttempt(system.killPid, spawned, paths.workdir);
    throw error;
  }
}

async function createDisk(
  context: BootContext,
  request: BootRequest,
  overlay: string,
): Promise<void> {
  const { imagePath, log } = request.options;
  log?.('Creating disk overlay');
  await createOverlay(context.system.run, imagePath, overlay);
  await growDisk(context, request, overlay);
}

/**
 * Create the qcow2 overlay over the immutable base image, under the image's
 * lock so the image cache sweep never deletes it between the resolve and the
 * overlay naming it. A base image whose lock cannot be written (a local image
 * in a read-only dir) is used unlocked.
 */
async function createOverlay(run: RunLike, imagePath: string, overlay: string): Promise<void> {
  const releaseImage = await lockVmImage(imagePath).catch(() => undefined);
  try {
    await run(QEMU_IMG_BINARY, ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', imagePath, overlay]);
  } finally {
    await releaseImage?.();
  }
}

/** Grow the overlay to the auto-sized disk (see resolveAutoDiskMiB). */
async function growDisk(
  context: BootContext,
  request: BootRequest,
  overlay: string,
): Promise<void> {
  const { config, system } = context;
  const { spec, options } = request;
  const { log } = options;
  const diskMiB = await resolveAutoDiskMiB(system.freeSpace, config.workRoot, spec.diskMiB);
  if (!diskMiB) return;
  try {
    await system.run(QEMU_IMG_BINARY, ['resize', overlay, `${diskMiB}M`]);
  } catch (error) {
    // A target below the image's virtual size makes qemu-img refuse to shrink,
    // a safe no-op: keep the base size and boot on.
    log?.(`Disk auto-resize skipped (${describeError(error).message}); using image size`);
  }
}

/** Write the cloud-init NoCloud seed ISO: the guest's job dir. */
async function writeSeedIso(
  run: RunLike,
  paths: WorkDirPaths,
  cloudInit: CloudInitOptions,
  log: BootLog,
): Promise<void> {
  log?.('Building cloud-init seed');
  const { userData, metaData } = buildCloudInitSeed(cloudInit);
  await fs.writeFile(paths.userData, userData);
  await fs.writeFile(paths.metaData, metaData);
  await run(ISO_BINARY, [
    '-output',
    paths.seedIso,
    '-volid',
    'cidata',
    '-joliet',
    '-rock',
    paths.userData,
    paths.metaData,
  ]);
}

/** Spawn QEMU detached, wrapped in numactl when its first GPU is on a NUMA node. */
function spawnQemu(
  context: BootContext,
  spec: VmSpec,
  paths: WorkDirPaths,
  devices: QemuDevices,
  log: BootLog,
): ChildProcess {
  const { config, system, biosPath } = context;
  const { apiHostPort, cid } = devices;
  const args = buildQemuArgs(spec, paths, {
    accel: config.accel,
    apiHostPort,
    guestCid: cid,
    biosPath,
  });
  // The full argv, so a boot that "succeeds" but behaves wrong (only some
  // passed-through GPUs initialise) can be diagnosed against the exact command.
  log?.(`QEMU args: ${args.join(' ')}`);
  const numaNode = readGpuNumaNode(system, spec.gpus);
  if (numaNode === undefined) return spawnDetached(system.spawn, QEMU_BINARY, args, paths.qemuLog);
  log?.(`Pinning to NUMA node ${numaNode}`);
  const pinned = [`--cpunodebind=${numaNode}`, `--membind=${numaNode}`, QEMU_BINARY, ...args];
  return spawnDetached(system.spawn, NUMA_TOOL, pinned, paths.qemuLog);
}

/**
 * The NUMA node to pin a VM's cores and memory to: its first GPU's, so passthrough is
 * NUMA-local on multi-socket hosts; none without GPUs or on a single-node host. numactl execs
 * QEMU, so the pid is QEMU's either way.
 */
function readGpuNumaNode(system: QemuHypervisorSystem, gpus: string[]): number | undefined {
  const [gpu] = gpus;
  return gpu === undefined ? undefined : system.readPciNumaNode(gpu);
}

/**
 * Rejects when QEMU fails to start or exits, with the reason from its log, so
 * a launch failure (VFIO, memlock, NUMA membind, a guest-cid collision the
 * kernel arbitrated) surfaces instead of an opaque QMP ECONNREFUSED later.
 */
function watchForEarlyExit(qemu: ChildProcess, qemuLog: string): Promise<never> {
  const exited = new Promise<never>((_, reject) => {
    qemu.once('error', (error: Error) =>
      reject(new Error(`QEMU failed to start: ${error.message}`)),
    );
    qemu.once('exit', (code: number | null, signal: string | null) => {
      void readLogTail(qemuLog).then((tail) => reject(new QemuExitedError(code, signal, tail)));
    });
  });
  // A normal end-of-VM exit rejects this too; keep it from ever surfacing as
  // an unhandled rejection once the boot has moved past this race.
  exited.catch(() => undefined);
  return exited;
}

function startBridge(
  system: QemuHypervisorSystem,
  paths: WorkDirPaths,
  hostPort: number,
  hostSocket: string,
  log: BootLog,
): ChildProcess {
  log?.('Bridging vsock host channel');
  const bridge = spawnBridge(system.spawn, paths.bridgeLog, hostPort, hostSocket);
  bridge.on('error', (error) => log?.(`vsock host bridge error: ${error.message}`));
  return bridge;
}

/** Connect QMP and the console once QEMU has made their sockets, or fail with its exit. */
function connectVm(
  system: QemuHypervisorSystem,
  paths: WorkDirPaths,
  qemuEarlyExit: Promise<never>,
  log: BootLog,
): Promise<VmConnection> {
  log?.('Connecting to the VM');
  return Promise.race([connectVmSockets(system, paths), qemuEarlyExit]);
}

/**
 * The bridge's pid, or {@link BridgeExitedError}. socat binds its VSOCK
 * listener at spawn, so by the time QEMU is connectable a bind failure has long
 * surfaced as an exit: caught here rather than shipping a VM whose host channel
 * would hang up requests.
 */
async function assertBridgeRunning(
  bridge: ChildProcess,
  connection: VmConnection,
  bridgeLog: string,
): Promise<number> {
  if (bridge.pid !== undefined && !hasExited(bridge)) return bridge.pid;
  connection.qmp.close();
  connection.serial.destroy();
  throw new BridgeExitedError(await readLogTail(bridgeLog));
}

/**
 * Reap everything a failed attempt spawned, so it leaves no QEMU or socat
 * bridge holding host-global vsock resources, and remove its work dir.
 */
async function reapAttempt(
  kill: KillLike,
  spawned: SpawnedProcesses,
  workdir: string,
): Promise<void> {
  const { qemu, bridge } = spawned;
  if (bridge?.pid !== undefined) killProcessGroup(kill, bridge.pid);
  if (qemu?.pid !== undefined) {
    killProcess(kill, qemu.pid);
    // A retry (or the caller's next boot) reuses this GPU: wait until the
    // killed QEMU has released it (see QEMU_REAP_TIMEOUT_MS).
    await waitAtMost(childExit(qemu), QEMU_REAP_TIMEOUT_MS);
  }
  await fs.rm(workdir, { recursive: true, force: true }).catch(() => undefined);
}
