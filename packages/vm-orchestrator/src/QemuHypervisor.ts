import type { ChildProcess } from 'child_process';

import { bootAttempt, type BootContext } from './bootAttempt.js';
import { isGpuStillHeld, isHostPortCollision, isVsockCollision } from './bootErrors.js';
import { CidRegistry } from './CidRegistry.js';
import { GpuPool } from './GpuPool.js';
import {
  VmNotRunningError,
  type BootOptions,
  type Hypervisor,
  type VmInstance,
  type VmRecord,
} from './Hypervisor.js';
import { killProcessGroup } from './processes.js';
import {
  resolveQemuHypervisorConfig,
  resolveQemuHypervisorSystem,
  type QemuHypervisorConfig,
  type QemuHypervisorSystem,
  type ResolvedQemuHypervisorConfig,
} from './QemuHypervisorConfig.js';
import { QemuVmInstance } from './QemuVmInstance.js';
import { connectVmSockets, type VmConnection } from './sockets.js';
import { sleep } from './util.js';
import { VmStateManager } from './VmStateManager.js';
import type { VmSpec } from './VmSpec.js';
import { bridgeCommandMarker, hostVsockPort, spawnBridge } from './vsockBridge.js';
import { removeWorkDir, sweepWorkDirs, workDirPaths } from './workDirs.js';

/** Boot attempts per VM when the kernel reports our vsock CID/port or a host port taken. */
const MAX_BOOT_ATTEMPTS = 3;
/** Boot retries while the GPU is still held by a previous VM. */
const MAX_GPU_BUSY_RETRIES = 9;

/** Where a boot's retries stand. */
interface RetryState {
  attempt: number;
  gpuBusyRetries: number;
  firstAttemptAt: number;
}

/**
 * Boots VMs with QEMU. QEMU and the vsock bridge are spawned detached (own
 * session, output to files in the work dir), so they outlive the node
 * process; the {@link VmRecord} a boot returns is how a later process attaches
 * to them. A boot first moves the VM's GPUs to vfio-pci, and is retried when
 * the kernel reports a vsock CID or host port taken, and while a previous VM
 * still holds the GPU.
 */
export class QemuHypervisor implements Hypervisor {
  private readonly config: ResolvedQemuHypervisorConfig;
  private readonly system: QemuHypervisorSystem;
  private readonly gpus = new GpuPool();
  private readonly cids: CidRegistry;
  /** The OVMF firmware a GPU VM boots; undefined: the default firmware. */
  private readonly biosPath: string | undefined;
  /** CIDs the kernel reported taken despite a free lock: skipped while this process lives. */
  private readonly badCids = new Set<number>();

  constructor(config: QemuHypervisorConfig, system: Partial<QemuHypervisorSystem> = {}) {
    this.config = resolveQemuHypervisorConfig(config);
    this.system = resolveQemuHypervisorSystem(system);
    this.biosPath = this.system.discoverUefiBios();
    this.cids = new CidRegistry(
      { dir: this.config.cidLockDir },
      { isPidAlive: this.system.isPidAlive },
    );
  }

  async boot(spec: VmSpec, opts: BootOptions): Promise<VmInstance> {
    // The GPUs are reserved first so a boot fails fast, before any IO, while a
    // previous VM still holds them.
    this.gpus.reserve(spec.gpus);
    try {
      await this.system.bindGpusToVfio(spec.gpus);
      return await this.bootWithRetries(spec, opts);
    } catch (error) {
      this.gpus.release(spec.gpus);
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
    if (!(await this.isRunning(record))) throw new VmNotRunningError(record);
    this.gpus.hold(record.gpus);
    try {
      const connection = await connectVmSockets(this.system, workDirPaths(record.workdir));
      const bridgePid = await this.reviveBridge(record);
      if (bridgePid === undefined) {
        connection.qmp.close();
        connection.serial.destroy();
        throw new Error('vsock host bridge failed to start');
      }
      return this.instance({ ...record, bridgePid }, connection);
    } catch (error) {
      this.gpus.release(record.gpus);
      throw error;
    }
  }

  isRunning(record: VmRecord): Promise<boolean> {
    return this.isLive(record.qemuPid, `${record.workdir}/`);
  }

  sweepWorkDirs(keep: string[]): Promise<void> {
    return sweepWorkDirs(this.config.workRoot, keep, this.system.commandLines);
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
    if (await this.isRunning(record)) {
      throw new Error(`VM ${record.workdir} is still running (QEMU pid ${record.qemuPid})`);
    }
    if (await this.isBridgeLive(record)) killProcessGroup(this.system.killPid, record.bridgePid);
    await this.cids.release(record.cid, record.qemuPid);
    this.gpus.release(record.gpus);
    await removeWorkDir(record.workdir);
  }

  /**
   * Boot attempts, each with a CID claimed from the host-global registry so
   * co-tenant nodes' VMs never collide on a guest CID, nor (the host port
   * being base + CID) on a bridge.
   */
  private async bootWithRetries(spec: VmSpec, options: BootOptions): Promise<VmInstance> {
    const retries: RetryState = { attempt: 1, gpuBusyRetries: 0, firstAttemptAt: Date.now() };
    for (; ; retries.attempt++) {
      const cid = await this.cids.claim((candidate) => this.badCids.has(candidate));
      try {
        const vm = await bootAttempt(this.bootContext(), { spec, options, cid });
        return this.instance(vm.record, vm, vm.qemu);
      } catch (error) {
        await this.cids.release(cid);
        if (!(await this.shouldRetry(error, cid, spec.gpus, retries, options))) throw error;
      }
    }
  }

  /** Is a failed attempt retried? Logs why, and waits out a held GPU. */
  private async shouldRetry(
    error: unknown,
    cid: number,
    gpus: string[],
    retries: RetryState,
    { log }: BootOptions,
  ): Promise<boolean> {
    const hasAttemptsLeft = retries.attempt < MAX_BOOT_ATTEMPTS;
    if (hasAttemptsLeft && isVsockCollision(error)) {
      this.badCids.add(cid);
      log?.(`vsock CID ${cid} is taken on the host; retrying with a fresh CID`);
      return true;
    }
    if (hasAttemptsLeft && isHostPortCollision(error)) {
      log?.('A forwarded host port was taken; retrying with a fresh port');
      return true;
    }
    if (!isGpuStillHeld(error) || retries.gpuBusyRetries >= MAX_GPU_BUSY_RETRIES) return false;
    retries.gpuBusyRetries++;
    log?.(this.describeGpuBusyRetry(gpus, retries));
    await sleep(this.config.gpuBusyRetryDelayMs);
    return true;
  }

  /**
   * Logged per attempt, with the time since the first, so the log records how
   * long the previous VM kept the GPU after its QEMU exited.
   */
  private describeGpuBusyRetry(gpus: string[], retries: RetryState): string {
    const elapsedS = Math.round((Date.now() - retries.firstAttemptAt) / 1000);
    const delayS = Math.round(this.config.gpuBusyRetryDelayMs / 1000);
    return (
      `GPU ${gpus.join(',')} is still held by a previous VM ` +
      `(${elapsedS}s since first attempt); ` +
      `retry ${retries.gpuBusyRetries}/${MAX_GPU_BUSY_RETRIES} in ${delayS}s`
    );
  }

  private bootContext(): BootContext {
    return { config: this.config, system: this.system, cids: this.cids, biosPath: this.biosPath };
  }

  /** The record's bridge pid while it lives, else a re-spawned bridge's (undefined: it failed). */
  private async reviveBridge(record: VmRecord): Promise<number | undefined> {
    if (await this.isBridgeLive(record)) return record.bridgePid;
    const { bridgeLog } = workDirPaths(record.workdir);
    const hostPort = hostVsockPort(record.cid);
    const bridge = spawnBridge(this.system.spawn, bridgeLog, hostPort, record.hostSocket);
    bridge.on('error', () => {
      // a bridge that fails to start has no pid, which attach reports
    });
    return bridge.pid;
  }

  private instance(record: VmRecord, connection: VmConnection, qemu?: ChildProcess): VmInstance {
    const consoleLog = new VmStateManager(
      connection.serial,
      workDirPaths(record.workdir).consoleLog,
    );
    consoleLog.start();
    return new QemuVmInstance(
      { record, qmp: connection.qmp, consoleLog, qemu },
      {
        isPidAlive: this.system.isPidAlive,
        killPid: this.system.killPid,
        release: async () => {
          this.gpus.release(record.gpus);
          await this.cids.release(record.cid, record.qemuPid);
        },
      },
    );
  }

  private isBridgeLive(record: VmRecord): Promise<boolean> {
    return this.isLive(record.bridgePid, bridgeCommandMarker(hostVsockPort(record.cid)));
  }

  /** Is `pid` alive with `marker` in its command line? */
  private async isLive(pid: number, marker: string): Promise<boolean> {
    if (!this.system.isPidAlive(pid)) return false;
    return (await this.system.pidCommand(pid))?.includes(marker) ?? false;
  }
}
