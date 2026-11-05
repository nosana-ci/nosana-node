import { spawn } from 'child_process';
import type net from 'net';

import { DEFAULT_ACCEL } from './buildQemuArgs.js';
import { statfsCapacity, type FreeSpaceLike } from './diskSizing.js';
import { discoverUefiBios } from './firmware.js';
import { readPciNumaNode, type PciNumaNodeReader } from './pciNuma.js';
import {
  isPidAlive,
  killPid,
  procCmdline,
  procCommandLines,
  runToCompletion,
  type KillLike,
  type RunLike,
  type SpawnLike,
} from './processes.js';
import type { QmpClient } from './QmpClient.js';
import { allocateFreePort, connectQmpWithRetry, connectSerialWithRetry } from './sockets.js';
import { bindGpusToVfio, type VfioBinder } from './vfioBinding.js';
import type { CommandLinesLike } from './workDirs.js';

/** Delay between boot retries while a VFIO GPU is still held by a previous VM. */
const DEFAULT_GPU_BUSY_RETRY_DELAY_MS = 10_000;

/**
 * Where and how a QemuHypervisor boots VMs; what each VM gets (vCPUs, memory, GPUs, disk) is
 * its VmSpec.
 */
export interface QemuHypervisorConfig {
  /** Where VM work dirs are made; the disk is sized from its filesystem's free space. */
  workRoot: string;
  /** QEMU accelerator: 'kvm' (default) on a Linux host, 'tcg' to emulate. */
  accel?: string;
  /** Directory of the host-global vsock CID lock registry (default: see CidRegistry). */
  cidLockDir?: string;
  /** Delay between boot retries while a GPU is still held (default 10s). */
  gpuBusyRetryDelayMs?: number;
}

/** How a QemuHypervisor acts on the host; tests inject fakes for any of it. */
export interface QemuHypervisorSystem {
  /** Spawn QEMU and the vsock bridge. */
  spawn: SpawnLike;
  /** Run qemu-img and the ISO tool to completion. */
  run: RunLike;
  /** Connect QEMU's QMP control socket (default: with retry while QEMU starts). */
  connectQmp: (socketPath: string) => Promise<QmpClient>;
  /** Connect QEMU's serial console socket (default: with retry while QEMU starts). */
  connectSerial: (socketPath: string) => Promise<net.Socket>;
  /** Allocate a free host port for the job API forward (default: OS-assigned). */
  allocatePort: () => Promise<number>;
  /** Probe the work root's filesystem capacity for disk auto-sizing (default: statfs). */
  freeSpace: FreeSpaceLike;
  /** Find the OVMF firmware a GPU VM boots, once (default: the well-known paths). */
  discoverUefiBios: () => string | undefined;
  /** Read the NUMA node of a GPU, which its VM is pinned to (default: sysfs). */
  readPciNumaNode: PciNumaNodeReader;
  /** Move a VM's GPUs to vfio-pci before it boots (default: sysfs, see bindGpusToVfio). */
  bindGpusToVfio: VfioBinder;
  /** Is a pid alive? */
  isPidAlive: (pid: number) => boolean;
  /** A pid's command line, to tell a recorded process from a recycled pid (default: procfs). */
  pidCommand: (pid: number) => Promise<string | undefined>;
  /** Every running process's command line, undefined when unlistable (default: procfs). */
  commandLines: CommandLinesLike;
  /** Signal a process (a negative pid: its process group). */
  killPid: KillLike;
}

/** The config the node passes, by the name the package has always exported. */
export type QemuHypervisorOptions = QemuHypervisorConfig;

/** A {@link QemuHypervisorConfig} with its defaults filled in. */
export interface ResolvedQemuHypervisorConfig extends QemuHypervisorConfig {
  accel: string;
  gpuBusyRetryDelayMs: number;
}

/** Fill in the config's defaults. */
export function resolveQemuHypervisorConfig(
  config: QemuHypervisorConfig,
): ResolvedQemuHypervisorConfig {
  return {
    ...config,
    accel: config.accel ?? DEFAULT_ACCEL,
    gpuBusyRetryDelayMs: config.gpuBusyRetryDelayMs ?? DEFAULT_GPU_BUSY_RETRY_DELAY_MS,
  };
}

/** The real host for whatever `system` leaves out. */
export function resolveQemuHypervisorSystem(
  system: Partial<QemuHypervisorSystem>,
): QemuHypervisorSystem {
  return {
    spawn,
    run: runToCompletion,
    connectQmp: connectQmpWithRetry,
    connectSerial: connectSerialWithRetry,
    allocatePort: allocateFreePort,
    freeSpace: statfsCapacity,
    discoverUefiBios,
    readPciNumaNode,
    bindGpusToVfio: (gpus) => bindGpusToVfio(gpus),
    isPidAlive,
    pidCommand: procCmdline,
    commandLines: procCommandLines,
    killPid,
    ...system,
  };
}
