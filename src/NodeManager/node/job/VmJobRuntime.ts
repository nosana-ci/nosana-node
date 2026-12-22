import fs from 'fs/promises';
import path from 'path';

import { applyLoggingProxyToClass, describeError } from '@nosana/common';
import {
  JOB_RUNTIME_FILES,
  JOB_RUNTIME_HOST_SOCKET,
  type JobRuntimeConsole,
  type JobRuntimeKind,
} from '@nosana/job-runtime/host';
import type { ResourceCacheSnapshot } from '@nosana/job-runtime/resources';
import {
  sweepVmImageCache,
  VM_CONSOLE_LOG,
  VmNotRunningError,
  waitAtMost,
  type Hypervisor,
  type VmInstance,
  type VmRecord,
} from '@nosana/vm-orchestrator';

import { trackVmSetup } from '../../monitoring/log/vmSetupLog.js';
import type { NodeRepository } from '../../repository/NodeRepository.js';
import { signFrpToken } from '../../sdk/index.js';
import { buildJobRuntimeEnv } from './buildJobRuntimeEnv.js';
import { followFile } from './followFile.js';
import { keepFailedConsole } from './keepFailedConsole.js';
import type { JobRuntimeEnvironment, JobRuntimeExit } from './JobRuntimeEnvironment.js';
import type { VmJobRuntimeConfig, VmJobRuntimeSystem } from './VmJobRuntimeConfig.js';

/** How long a powered-down guest gets to stop before QEMU is killed (as VM-POC). */
const SHUTDOWN_GRACE_MS = 20_000;
/** How often a followed console file is read for what the guest wrote since. */
const OUTPUT_POLL_MS = 250;

/**
 * Each job's runtime in a VM of its own: the golden image, booted with the job's directory
 * (the seed and the sidecar's environment) by cloud-init, runs the same `nosana/job-runtime`
 * image as a container in the guest, and the guest's `host.sock` is bridged over vsock to the
 * one the node serves in the job's directory (see docs/vm-runtime-plan.md). QEMU runs detached
 * from the node; its VmRecord, kept in the node's database by job, is how a later node process
 * attaches to it or reaps it.
 *
 * A VM is never restarted, and its cache dies with its overlay.
 */
export class VmJobRuntime implements JobRuntimeEnvironment {
  private readonly instances = new Map<string, VmInstance>();
  private readonly hypervisor: Hypervisor;
  private readonly repository: NodeRepository;
  private readonly sweepImageCache: typeof sweepVmImageCache;
  private readonly shutdownGraceMs: number;
  private readonly outputPollMs: number;

  constructor(
    private readonly config: VmJobRuntimeConfig,
    private readonly system: VmJobRuntimeSystem,
  ) {
    this.hypervisor = system.hypervisor;
    this.repository = system.repository;
    this.sweepImageCache = system.sweepImageCache ?? sweepVmImageCache;
    this.shutdownGraceMs = config.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
    this.outputPollMs = config.outputPollMs ?? OUTPUT_POLL_MS;
    applyLoggingProxyToClass(this);
  }

  /** A VM's cache dies with its overlay: its runtime starts from none. */
  public cacheSnapshot(): ResourceCacheSnapshot {
    const minDiskSpaceGb = this.config.getMinDiskSpaceGb?.();
    return {
      images: {},
      volumes: {},
      marketImages: [],
      marketVolumes: [],
      ...(minDiskSpaceGb === undefined ? {} : { minDiskSpaceGb }),
    };
  }

  /** ...and leaves no changes to the node's. */
  public writeBackCache(): void {
    // Nothing to take up: the guest's cache is its own.
  }

  /**
   * Resolves the golden image into the cache (downloaded and verified when missing), so the
   * next job's VM boots without waiting on it, then deletes the cached images nothing needs
   * any more.
   */
  public async prepare(): Promise<void> {
    await this.resolveGoldenImage();
    await this.sweepImages();
  }

  /**
   * Boots the job's VM on `hostDir`, the job's directory: the seed the session wrote there and
   * the sidecar's environment go in by cloud-init, the guest's `host.sock` is bridged to the
   * one in `hostDir`. A VM the job already has is destroyed first. The VM's record is kept by
   * job.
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
    const env = {
      ...this.guestEnv(jobAddress, kind, consoleOutput),
      FRP_TOKEN: await signFrpToken(jobAddress),
    };

    // The console shows the setup as one spinner; the boot's steps are not reported.
    const instance = await trackVmSetup(jobAddress, async () =>
      this.hypervisor.boot(this.config.spec, {
        imagePath: await this.resolveGoldenImage(),
        hostSocket: path.join(hostDir, JOB_RUNTIME_HOST_SOCKET),
        cloudInit: { seed, env },
      }),
    );
    this.instances.set(jobAddress, instance);
    this.repository.setVm(jobAddress, instance.record);
  }

  /**
   * Whether the job has a VM, running or not: one whose QEMU is gone has exited, and the wait
   * on it answers at once.
   */
  public async has(jobAddress: string): Promise<boolean> {
    return this.repository.getVm(jobAddress) !== undefined;
  }

  /**
   * Waits for the job's VM to be over. With the result reported (the runtime's last status,
   * which the node keeps), the guest is powered down, given its grace, and destroyed: exit 0.
   * QEMU going first is the job's end without it: exit 1. Undefined when the job has no VM. A
   * guest that never reports runs into the job's expiry, and `remove` destroys it.
   */
  public async wait(
    jobAddress: string,
    result: Promise<void>,
  ): Promise<JobRuntimeExit | undefined> {
    const record = this.repository.getVm(jobAddress);
    if (!record) return undefined;
    const instance = await this.heldOrAttached(jobAddress, record);
    // A QEMU that is gone, or runs but cannot be attached to, is given up on as one that
    // stopped; its record stays for remove, or the next sweep.
    if (!instance) return { exitCode: 1 };
    return this.waitForEnd(jobAddress, instance, result);
  }

  /**
   * Destroys the job's VM if it is still there, drops its record, then deletes the cached
   * images nothing needs any more. A VM already gone is no error.
   */
  public async remove(jobAddress: string): Promise<void> {
    await this.destroy(jobAddress);
    this.repository.deleteVm(jobAddress);
    await this.sweepImages();
  }

  /** Where the job's runtime serves its job API: QEMU's forward of guest 8080. */
  public async url(jobAddress: string): Promise<string | undefined> {
    const record = this.repository.getVm(jobAddress);
    if (!record || !(await this.hypervisor.isRunning(record))) return undefined;
    return `http://127.0.0.1:${record.apiHostPort}`;
  }

  /**
   * Follows the VM's serial console (the guest's boot, then the sidecar's console, which the
   * launcher sends there) from its start: the file the node keeps it in, read as it grows.
   * Undefined when the job has no VM.
   */
  public async output(
    jobAddress: string,
    read: (stream: 'stdout' | 'stderr', text: string) => void,
  ): Promise<(() => void) | undefined> {
    const record = this.repository.getVm(jobAddress);
    if (!record) return undefined;
    return followFile({
      file: path.join(record.workdir, VM_CONSOLE_LOG),
      // The serial line has no stderr.
      onText: (text) => read('stdout', text),
      pollMs: this.outputPollMs,
    });
  }

  /**
   * Destroys the VM of every job but `liveJob`, and drops its record; then the work dirs of
   * VMs that have no record (one this node booted but never recorded); then the image sweep.
   * A VM that will not go keeps its record, for the next sweep.
   */
  public async sweep(liveJob?: string): Promise<void> {
    const leftJobs = Object.keys(this.repository.listVms()).filter((job) => job !== liveJob);
    for (const jobAddress of leftJobs) await this.removeLeftVm(jobAddress);
    const recorded = Object.values(this.repository.listVms()).map(({ workdir }) => workdir);
    await this.hypervisor.sweepWorkDirs(recorded);
    await this.sweepImages();
  }

  /**
   * The sidecar's environment as ContainerJobRuntime sets it, plus what the guest's launcher
   * reads; the guest adds its own docker's.
   */
  private guestEnv(
    jobAddress: string,
    kind: JobRuntimeKind,
    consoleOutput: JobRuntimeConsole,
  ): Record<string, string> {
    const { runtimeImage, gpuPowerLimitWatts } = this.config;
    return {
      ...buildJobRuntimeEnv({ ...this.config, jobAddress, kind, consoleOutput }),
      JOB_RUNTIME_IMAGE: runtimeImage,
      ...(gpuPowerLimitWatts === undefined ? {} : { GPU_POWER_LIMIT: String(gpuPowerLimitWatts) }),
    };
  }

  /** The golden image as a local file; a failure names the image. */
  private async resolveGoldenImage(): Promise<string> {
    const { image } = this.config;
    try {
      return await this.system.resolveImage(image);
    } catch (error) {
      throw new Error(`Failed to get the golden VM image ${image}: ${describeError(error)}`);
    }
  }

  /**
   * The job's VM this process holds, else the one its record names, attached; undefined when
   * that QEMU is gone or cannot be attached to.
   */
  private async heldOrAttached(
    jobAddress: string,
    record: VmRecord,
  ): Promise<VmInstance | undefined> {
    const held = this.instances.get(jobAddress);
    if (held) return held;
    try {
      return await this.attached(jobAddress, record);
    } catch (error) {
      console.error(`Failed to attach to the VM of job ${jobAddress}: ${describeError(error)}`);
      return undefined;
    }
  }

  /**
   * Waits for the result or QEMU's exit, whichever comes first, and destroys the VM: after
   * powering the guest down and its grace, with the result.
   */
  private async waitForEnd(
    jobAddress: string,
    instance: VmInstance,
    result: Promise<void>,
  ): Promise<JobRuntimeExit> {
    const exited = instance.waitForExit().then(() => 'exited' as const);
    const first = await Promise.race([exited, result.then(() => 'result' as const)]);

    // Removed meanwhile: remove destroyed it.
    if (this.instances.get(jobAddress) !== instance) return { exitCode: 1 };
    if (first === 'result') {
      await instance.shutdown();
      await waitAtMost(exited, this.shutdownGraceMs);
    } else {
      const consoleFile = path.join(instance.record.workdir, VM_CONSOLE_LOG);
      await keepFailedConsole(jobAddress, consoleFile, this.config.workRoot);
    }
    await instance.destroy();
    this.instances.delete(jobAddress);
    return { exitCode: first === 'result' ? 0 : 1 };
  }

  /**
   * The job's VM attached from its record, and held. Of a QEMU no longer running, what it left
   * (its bridge, CID, GPUs and work dir) is released and undefined answered, its record kept.
   * Throws when a QEMU that runs cannot be attached to, or what a dead one left will not go.
   */
  private async attached(jobAddress: string, record: VmRecord): Promise<VmInstance | undefined> {
    let instance: VmInstance;
    try {
      instance = await this.hypervisor.attach(record);
    } catch (error) {
      if (!(error instanceof VmNotRunningError)) throw error;
      await this.hypervisor.release(record);
      return undefined;
    }
    this.instances.set(jobAddress, instance);
    // Attach starts a new bridge when the old one is gone.
    if (instance.record.bridgePid !== record.bridgePid) {
      this.repository.setVm(jobAddress, instance.record);
    }
    return instance;
  }

  /**
   * Destroys the job's VM: the one this process holds, else the one its record names (of a
   * QEMU no longer running, what it left is released).
   */
  private async destroy(jobAddress: string): Promise<void> {
    const instance = this.instances.get(jobAddress) ?? (await this.attachedFromRecord(jobAddress));
    if (!instance) return;
    this.instances.delete(jobAddress);
    await instance.destroy();
  }

  /** The job's VM attached from its record, when it has one (see attached). */
  private async attachedFromRecord(jobAddress: string): Promise<VmInstance | undefined> {
    const record = this.repository.getVm(jobAddress);
    return record ? this.attached(jobAddress, record) : undefined;
  }

  /** Destroys a VM an earlier runtime left and drops its record; one that will not go keeps it. */
  private async removeLeftVm(jobAddress: string): Promise<void> {
    try {
      await this.destroy(jobAddress);
      this.repository.deleteVm(jobAddress);
    } catch (error) {
      console.error(`Failed to remove the VM of job ${jobAddress}: ${describeError(error)}`);
    }
  }

  /** Deletes every cached image but the configured one that no VM backs. */
  private async sweepImages(): Promise<void> {
    const { cacheDir, image, workRoot } = this.config;
    await this.sweepImageCache(cacheDir, [image], workRoot, {
      log: (message) => console.log(message),
    }).catch((error) =>
      console.error(`Failed to sweep the VM image cache: ${describeError(error)}`),
    );
  }
}
