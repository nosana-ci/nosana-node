import fs from 'fs/promises';
import path from 'path';
import { StringDecoder } from 'string_decoder';
import { applyLoggingProxyToClass, describeError } from '@nosana/common';
import {
  isReadableStatus,
  JOB_RUNTIME_FILES,
  JOB_RUNTIME_HOST_SOCKET,
  JOB_RUNTIME_PORT,
  readJson,
  type JobRuntimeConsole,
  type JobRuntimeKind,
} from '@nosana/job-runtime/host';
import {
  removeWorkDir,
  resolveVmSpec,
  sweepVmImageCache,
  VM_CONSOLE_LOG,
  VmNotRunningError,
  waitAtMost,
  type Hypervisor,
  type VmInstance,
  type VmRecord,
  type VmResourceCapacity,
} from '@nosana/vm-orchestrator';

import type { NodeRepository } from '../../repository/NodeRepository.js';
import type { JobRuntimeEnvironment } from './JobRuntimeEnvironment.js';

/** How long a powered-down guest gets to stop before QEMU is killed (as VM-POC). */
const SHUTDOWN_GRACE_MS = 20_000;
/** How often the job's status file is read for the result. */
const STATUS_POLL_MS = 1_000;
/** How often a followed console file is read for what the guest wrote since. */
const OUTPUT_POLL_MS = 250;
/**
 * A VM work dir with no record is left alone this long after it last
 * changed: a co-tenant node sharing the work root may be booting it, its
 * QEMU not spawned yet.
 */
const UNRECORDED_WORKDIR_MIN_AGE_MS = 10 * 60 * 1000;
/** VM work dirs are `<workRoot>/nosana-vm-<random>` (QemuHypervisor). */
const WORK_DIR_PREFIX = 'nosana-vm-';

export interface VmJobRuntimeConfig {
  /** The golden image every job's VM boots (`GOLDEN_VM_IMAGE`); '' when unset. */
  image: string;
  /** Resolves `image` to a local file, downloading and verifying it when missing. */
  resolveImage: (image: string) => Promise<string>;
  /** Where `resolveImage` caches images. */
  cacheDir: string;
  /** Where the VMs' work dirs are (`VM_WORK_ROOT`). */
  workRoot: string;
  /** The vCPUs and memory a VM gets. */
  capacity: VmResourceCapacity;
  /** Whether the node's VFIO GPUs are passed to the VM. */
  gpu: boolean;
  /** Power cap (watts) the guest applies to each GPU. */
  gpuPowerLimitWatts?: number;
  /** The `nosana/job-runtime` image the guest pulls and runs (`JOB_RUNTIME_IMAGE`). */
  runtimeImage: string;
  nodeAddress: string;
  network: string;
  /** The node SDK's RPC endpoint, if it has one. */
  rpc?: string;
  frp: { serverAddr: string; serverPort: number; containerImage: string };
  resourceManagerImage: string;
  nodeVersion: string;
}

/** What the runtime reads of the host besides the hypervisor; injectable for tests. */
export interface VmJobRuntimeSystem {
  /** The command line of a running process; undefined when there is none. */
  pidCommand?: (pid: number) => Promise<string | undefined>;
  /** Every running process's command line; undefined when they cannot be listed. */
  commandLines?: () => Promise<string[] | undefined>;
  sweepImageCache?: typeof sweepVmImageCache;
  shutdownGraceMs?: number;
  statusPollMs?: number;
  outputPollMs?: number;
}

async function procCmdline(pid: number): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
    return raw ? raw.replaceAll('\0', ' ') : undefined;
  } catch {
    return undefined;
  }
}

async function procCommandLines(): Promise<string[] | undefined> {
  let pids: string[];
  try {
    pids = (await fs.readdir('/proc')).filter((entry) => /^\d+$/.test(entry));
  } catch {
    return undefined;
  }
  const lines = await Promise.all(pids.map((pid) => procCmdline(Number(pid))));
  return lines.filter((line): line is string => line !== undefined);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Each job's runtime in a VM of its own: the golden image, booted with the
 * job's directory (the seed and the sidecar's environment) by cloud-init,
 * runs the same `nosana/job-runtime` image as a container in the guest, and
 * the guest's `host.sock` is bridged over vsock to the one the node serves in
 * the job's directory (see docs/vm-runtime-plan.md). QEMU runs detached from
 * the node; its VmRecord, kept in the node's database by job, is how a later
 * node process attaches to it or reaps it.
 *
 * A VM is never restarted, and its cache dies with its overlay.
 */
export class VmJobRuntime implements JobRuntimeEnvironment {
  readonly keepsCache = false;
  readonly restartsRuntime = false;
  private readonly instances = new Map<string, VmInstance>();
  private readonly pidCommand: (pid: number) => Promise<string | undefined>;
  private readonly commandLines: () => Promise<string[] | undefined>;
  private readonly sweepImageCache: typeof sweepVmImageCache;
  private readonly shutdownGraceMs: number;
  private readonly statusPollMs: number;
  private readonly outputPollMs: number;

  constructor(
    private hypervisor: Hypervisor,
    private repository: NodeRepository,
    private config: VmJobRuntimeConfig,
    system: VmJobRuntimeSystem = {},
  ) {
    this.pidCommand = system.pidCommand ?? procCmdline;
    this.commandLines = system.commandLines ?? procCommandLines;
    this.sweepImageCache = system.sweepImageCache ?? sweepVmImageCache;
    this.shutdownGraceMs = system.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
    this.statusPollMs = system.statusPollMs ?? STATUS_POLL_MS;
    this.outputPollMs = system.outputPollMs ?? OUTPUT_POLL_MS;
    applyLoggingProxyToClass(this);
  }

  /**
   * Resolves the golden image into the cache (downloaded and verified when
   * missing), so the next job's VM boots without waiting on it, then deletes
   * the cached images nothing needs any more.
   */
  public async prepare(): Promise<void> {
    await this.resolveImage();
    await this.sweepImages();
  }

  /**
   * Boots the job's VM on `hostDir`, the job's directory: the seed the
   * session wrote there and the sidecar's environment go in by cloud-init,
   * the guest's `host.sock` is bridged to the one in `hostDir`. A VM the job
   * already has is destroyed first. The VM's record is kept by job.
   */
  public async start(
    jobAddress: string,
    hostDir: string,
    kind: JobRuntimeKind,
    /** What its console carries; `entries` for `nosana node run` to render. */
    consoleOutput: JobRuntimeConsole = 'text',
  ): Promise<void> {
    await this.destroy(jobAddress);

    const seed = await fs.readFile(path.join(hostDir, JOB_RUNTIME_FILES.seed), 'utf8');
    const imagePath = await this.resolveImage();
    const { frp, rpc } = this.config;

    const instance = await this.hypervisor.boot(
      resolveVmSpec({ gpu: this.config.gpu }, this.config.capacity),
      {
        imagePath,
        hostSocket: path.join(hostDir, JOB_RUNTIME_HOST_SOCKET),
        cloudInit: {
          seed,
          // The sidecar's environment as ContainerJobRuntime sets it, for
          // the guest's docker. JOB_RUNTIME_IMAGE, GPU_POWER_LIMIT and
          // HOST_VSOCK_PORT are added from the options and the boot.
          env: {
            JOB_ADDRESS: jobAddress,
            JOB_KIND: kind,
            NODE_ADDRESS: this.config.nodeAddress,
            NOSANA_NETWORK: this.config.network,
            ...(rpc ? { SOLANA_RPC: rpc } : {}),
            CONTAINER_RUNTIME: 'docker',
            DOCKER_SOCKET: '/var/run/docker.sock',
            GPU: 'all',
            FRP_SERVER_ADDR: frp.serverAddr,
            FRP_SERVER_PORT: frp.serverPort.toString(),
            FRP_SERVER_IMAGE: frp.containerImage,
            RESOURCE_MANAGER_IMAGE: this.config.resourceManagerImage,
            NOSANA_NODE_VERSION: this.config.nodeVersion,
            JOB_RUNTIME_PORT: JOB_RUNTIME_PORT.toString(),
            ...(consoleOutput === 'entries'
              ? { JOB_RUNTIME_CONSOLE: 'entries', FORCE_COLOR: '1' }
              : {}),
          },
          jobRuntimeImage: this.config.runtimeImage,
          ...(this.config.gpuPowerLimitWatts !== undefined
            ? { gpuPowerLimit: this.config.gpuPowerLimitWatts }
            : {}),
        },
        log: (message) => console.log(`VM of job ${jobAddress}: ${message}`),
      },
    );
    this.instances.set(jobAddress, instance);
    this.repository.setVm(jobAddress, instance.record);
  }

  /**
   * Whether the job has a VM, running or not: one whose QEMU is gone has
   * exited, and the wait on it answers at once.
   */
  public async has(jobAddress: string): Promise<boolean> {
    return this.repository.getVm(jobAddress) !== undefined;
  }

  /** A VM runs out on the image it booted; the next job boots the new one. */
  public async isOutdated(): Promise<boolean> {
    return false;
  }

  /**
   * Waits for the job's VM to be over. With the result in the job's status
   * (the runtime's last status, which the node keeps), the guest is powered
   * down, given its grace, and destroyed: exit 0. QEMU going first is the
   * job's end without it: exit 1. Undefined when the job has no VM. A guest
   * that never reports runs into the job's expiry, and `remove` destroys it.
   */
  public async wait(jobAddress: string): Promise<{ exitCode: number } | undefined> {
    const record = this.repository.getVm(jobAddress);
    if (!record) return undefined;

    let instance = this.instances.get(jobAddress);
    if (!instance) {
      try {
        instance = await this.attach(jobAddress, record);
      } catch (error) {
        // A QEMU that runs but cannot be attached to is given up on as one
        // that stopped; its record stays for remove, or the next sweep.
        if (error instanceof VmNotRunningError) {
          await this.release(jobAddress, record);
        } else {
          console.error(`Failed to attach to the VM of job ${jobAddress}: ${describeError(error)}`);
        }
        return { exitCode: 1 };
      }
    }

    const statusFile = path.join(path.dirname(record.hostSocket), JOB_RUNTIME_FILES.status);
    let watching = true;
    const exited = instance.waitForExit().then(() => 'exited' as const);
    const reported = (async () => {
      while (watching && !hasResult(statusFile)) await sleep(this.statusPollMs);
      return 'result' as const;
    })();
    const first = await Promise.race([exited, reported]);
    watching = false;

    // Removed meanwhile: remove destroyed it.
    if (this.instances.get(jobAddress) !== instance) return { exitCode: 1 };
    if (first === 'result') {
      await instance.shutdown();
      await waitAtMost(exited, this.shutdownGraceMs);
    }
    await instance.destroy();
    this.instances.delete(jobAddress);
    return { exitCode: first === 'result' ? 0 : 1 };
  }

  /** Never called: a VM is not restarted (restartsRuntime). */
  public async restart(jobAddress: string): Promise<void> {
    console.error(`The VM of job ${jobAddress} is not restarted`);
  }

  /**
   * Destroys the job's VM if it is still there, drops its record, then
   * deletes the cached images nothing needs any more. A VM already gone is
   * no error.
   */
  public async remove(jobAddress: string): Promise<void> {
    await this.destroy(jobAddress);
    this.repository.deleteVm(jobAddress);
    await this.sweepImages();
  }

  /** Where the job's runtime serves its job API: QEMU's forward of guest 8080. */
  public async url(jobAddress: string): Promise<string | undefined> {
    const record = this.repository.getVm(jobAddress);
    if (!record || !(await this.isRunning(record))) return undefined;
    return `http://127.0.0.1:${record.apiHostPort}`;
  }

  /**
   * Follows the VM's serial console (the guest's boot, then the sidecar's
   * console, which the launcher sends there) from its start: the file the
   * node keeps it in, read as it grows. The serial line has no stderr: all
   * of it is stdout. Undefined when the job has no VM.
   */
  public async output(
    jobAddress: string,
    read: (stream: 'stdout' | 'stderr', text: string) => void,
  ): Promise<(() => void) | undefined> {
    const record = this.repository.getVm(jobAddress);
    if (!record) return undefined;

    const file = path.join(record.workdir, VM_CONSOLE_LOG);
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.alloc(64 * 1024);
    let following = true;
    void (async () => {
      // Kept open once there: the VM's removal unlinks the file, and what
      // the guest wrote last is still read from it.
      let handle: fs.FileHandle | undefined;
      let position = 0;
      try {
        while (following) {
          handle ??= await fs.open(file, 'r').catch(() => undefined);
          const bytesRead = handle
            ? (await handle.read(buffer, 0, buffer.length, position)).bytesRead
            : 0;
          if (bytesRead > 0) {
            position += bytesRead;
            read('stdout', decoder.write(buffer.subarray(0, bytesRead)));
          } else {
            await sleep(this.outputPollMs);
          }
        }
      } catch {
        // A console that cannot be read is not followed further.
      } finally {
        await handle?.close().catch(() => undefined);
      }
    })();
    return () => {
      following = false;
    };
  }

  /**
   * Destroys the VM of every job but `liveJob`, and drops its record; then
   * removes every VM work dir under the work root that has no record and no
   * process naming it (a VM this node booted but never recorded); then the
   * image sweep. A VM that will not go keeps its record, for the next sweep.
   */
  public async sweep(liveJob?: string): Promise<void> {
    for (const jobAddress of Object.keys(this.repository.listVms())) {
      if (jobAddress === liveJob) continue;
      try {
        await this.destroy(jobAddress);
        this.repository.deleteVm(jobAddress);
      } catch (error) {
        console.error(`Failed to remove the VM of job ${jobAddress}: ${describeError(error)}`);
      }
    }
    await this.removeUnrecordedWorkDirs();
    await this.sweepImages();
  }

  private image(): string {
    if (!this.config.image) {
      throw new Error('GOLDEN_VM_IMAGE is not set: a VM node needs the golden image to boot');
    }
    return this.config.image;
  }

  /** The golden image as a local file; a failure names the image. */
  private async resolveImage(): Promise<string> {
    const image = this.image();
    try {
      return await this.config.resolveImage(image);
    } catch (error) {
      throw new Error(`Failed to get the golden VM image ${image}: ${describeError(error)}`);
    }
  }

  private async attach(jobAddress: string, record: VmRecord): Promise<VmInstance> {
    const instance = await this.hypervisor.attach(record);
    this.instances.set(jobAddress, instance);
    // Attach starts a new bridge when the old one is gone.
    if (instance.record.bridgePid !== record.bridgePid) {
      this.repository.setVm(jobAddress, instance.record);
    }
    return instance;
  }

  /**
   * Destroys the job's VM: the one this process holds, else the one its
   * record names (of a QEMU no longer running, what it left is released).
   */
  private async destroy(jobAddress: string): Promise<void> {
    let instance = this.instances.get(jobAddress);
    if (!instance) {
      const record = this.repository.getVm(jobAddress);
      if (!record) return;
      try {
        instance = await this.hypervisor.attach(record);
      } catch (error) {
        if (!(error instanceof VmNotRunningError)) throw error;
        await this.hypervisor.release(record);
        return;
      }
    }
    this.instances.delete(jobAddress);
    await instance.destroy();
  }

  /**
   * Frees what the job's dead VM left (its bridge, CID, GPUs and work dir),
   * keeping its record; a failure is logged; remove or the next sweep tries again.
   */
  private async release(jobAddress: string, record: VmRecord): Promise<void> {
    await this.hypervisor.release(record).catch((error) =>
      console.error(`Failed to release the VM of job ${jobAddress}: ${describeError(error)}`),
    );
  }

  /** Is the record's QEMU running? A recycled pid does not name its work dir. */
  private async isRunning(record: VmRecord): Promise<boolean> {
    return (await this.pidCommand(record.qemuPid))?.includes(`${record.workdir}/`) ?? false;
  }

  private async removeUnrecordedWorkDirs(): Promise<void> {
    const root = this.config.workRoot;
    const recorded = new Set(
      Object.values(this.repository.listVms()).map(({ workdir }) => path.resolve(workdir)),
    );
    const entries = await fs.readdir(root).catch(() => [] as string[]);
    let commandLines: string[] | undefined;
    for (const name of entries) {
      if (!name.startsWith(WORK_DIR_PREFIX)) continue;
      const dir = path.join(root, name);
      if (recorded.has(path.resolve(dir))) continue;
      // Only a VM's work dir has an overlay: the image cache does not.
      if (!(await exists(path.join(dir, 'overlay.qcow2')))) continue;
      const changed = (await fs.stat(dir).catch(() => undefined))?.mtimeMs;
      if (changed === undefined || Date.now() - changed < UNRECORDED_WORKDIR_MIN_AGE_MS) continue;
      // Listed once, and only when there is something to remove; unlistable,
      // nothing is removed.
      commandLines ??= await this.commandLines();
      if (!commandLines) return;
      if (commandLines.some((line) => line.includes(`${dir}/`))) continue;
      await removeWorkDir(dir).catch((error) =>
        console.error(`Failed to remove VM work dir ${dir}: ${describeError(error)}`),
      );
    }
  }

  /** Deletes every cached image but the configured one that no VM backs. */
  private async sweepImages(): Promise<void> {
    await this.sweepImageCache(this.config.cacheDir, [this.config.image], this.config.workRoot, {
      log: (message) => console.log(message),
    }).catch((error) =>
      console.error(`Failed to sweep the VM image cache: ${describeError(error)}`),
    );
  }
}

/** Whether the job's status, as the node keeps it, carries the result. */
function hasResult(statusFile: string): boolean {
  const status = readJson<unknown>(statusFile);
  return isReadableStatus(status) && status.result !== undefined;
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}
