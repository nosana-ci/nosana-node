import fs from 'node:fs/promises';
import path from 'node:path';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { safeRemoveMountTree } from '../../host/safeRemoveMountTree.js';
import { abortable, abortError } from '../../utils/abort.js';
import {
  RcloneVolumeConflictError,
  RcloneVolumeNotFoundError,
  STAGING_VOLUMES_DIR,
  type MountedVolumeView,
  type MountVolumeOutcome,
  type RcloneMountConfig,
  type RcloneMountReporter,
  type RcloneNodeErrorReporter,
  type RcloneSpaceReclaimer,
  type RcloneUnmountReport,
  type UnmountVolumeResult,
  type VolumeMountSource,
} from './rcloneConfig.js';
export { RcloneVolumeConflictError, RcloneVolumeNotFoundError, type MountVolumeOutcome };
import type { VerifyMountPropagationFn } from './rcloneMountProbe.js';
import { removeSidecarResources } from './rcloneSidecar.js';
import {
  resolveOrStartSidecar,
  wrapMountError,
  type SidecarLaunchContext,
} from './rcloneSidecarLauncher.js';
import {
  buildSidecarLayout,
  toMountedVolumeView,
  toMountOutcome,
  type ActiveRcloneMount,
} from './rcloneSidecarLayout.js';
import {
  discoverUntrackedSidecars,
  isSidecarHealthy,
  sweepOrphanedSidecars,
  tryAdoptRunningSidecar,
} from './rcloneSidecarRecovery.js';
import { RcloneSpaceWatcher } from './rcloneSpaceWatcher.js';
import {
  collectTeardownErrors,
  teardownRcloneMount,
  type TeardownMountContext,
} from './rcloneTeardown.js';
import { isValidVolumeName, rcloneMountId, type S3RcloneSpec } from './rcloneVolumeSpec.js';

const MOUNT_RETRY_ATTEMPTS = 3;
const MOUNT_RETRY_BASE_DELAY_MS = 1_000;
const FLUSH_STALL_TIMEOUT_MS = 60_000;
const FLUSH_MAX_WAIT_MS = 30 * 60_000;
const OUT_OF_SPACE_POLL_MS = 15_000;

export type RcloneMountManagerOptions = {
  jobId: string;
  hostDir: string;
  config: RcloneMountConfig;
  reclaimSpace?: RcloneSpaceReclaimer;
  report?: RcloneMountReporter;
  reportNodeError?: RcloneNodeErrorReporter;
  /** Returns all S3 credentials declared across job revisions so crash recovery redacts them. */
  getJobSecrets?: () => readonly string[];
  outOfSpacePollIntervalMs?: number;
  mountRetryAttempts?: number;
  mountRetryBaseDelayMs?: number;
  flushStallTimeoutMs?: number;
  flushMaxWaitMs?: number;
  verifyMountPropagation?: VerifyMountPropagationFn;
};

/**
 * Manages hardened node-controlled `rclone/rclone` sidecar containers for
 * cloud-backed job volumes. Every sidecar mounts its remote into
 * `<hostDir>/volumes/<volumeName>` with `rshared` propagation, which propagates
 * live into every job container's default `/mnt/nosana/volumes` (`ro,rslave`)
 * staging mount as well as any explicit per-op bind mount.
 */
export class RcloneMountManager {
  private readonly active = new Map<string, ActiveRcloneMount>();
  private readonly pending = new Map<
    string,
    { mountId: string; promise: Promise<ActiveRcloneMount> }
  >();
  private readonly unmounting = new Map<string, Promise<UnmountVolumeResult>>();
  private readonly recordedSecrets = new Set<string>();
  private readonly managerAbort = new AbortController();
  private readonly spaceWatcher?: RcloneSpaceWatcher;
  private readonly mountRetryAttempts: number;
  private readonly mountRetryBaseDelayMs: number;
  private readonly flushStallTimeoutMs: number;
  private readonly flushMaxWaitMs: number;
  private hostStagingRoot?: Promise<string>;
  private closed = false;

  constructor(
    private readonly orchestration: ContainerOrchestrationInterface,
    private readonly pullImage: (
      image: string,
      options?: { controller?: AbortController },
    ) => Promise<void>,
    private readonly options: RcloneMountManagerOptions,
  ) {
    this.mountRetryAttempts = options.mountRetryAttempts ?? MOUNT_RETRY_ATTEMPTS;
    this.mountRetryBaseDelayMs = options.mountRetryBaseDelayMs ?? MOUNT_RETRY_BASE_DELAY_MS;
    this.flushStallTimeoutMs = options.flushStallTimeoutMs ?? FLUSH_STALL_TIMEOUT_MS;
    this.flushMaxWaitMs = options.flushMaxWaitMs ?? FLUSH_MAX_WAIT_MS;
    if (options.reclaimSpace) {
      this.spaceWatcher = new RcloneSpaceWatcher(
        () => this.active.values(),
        options.reclaimSpace,
        options.outOfSpacePollIntervalMs ?? OUT_OF_SPACE_POLL_MS,
        options.config.cacheMaxSize,
        options.report,
      );
    }
  }

  /** Ensures `<hostDir>/volumes` exists and returns its resolved host path for `ro,rslave` staging. */
  public ensureStagingRoot(): Promise<string> {
    return (this.hostStagingRoot ??= this.prepareStagingRoot().catch((error) => {
      this.hostStagingRoot = undefined;
      throw error;
    }));
  }

  /** Ensures a live, verified rclone mount exists for `spec` and returns its host path. */
  public async ensureMount(
    spec: S3RcloneSpec,
    controller?: AbortController,
  ): Promise<string> {
    const outcome = await this.mountVolume(spec, { controller, source: 'job-definition' });
    return outcome.hostDataDir;
  }

  /**
   * Unified mount path used by both preloaded job-definition volumes and live
   * Job API volume requests. Reuses an identical healthy mount idempotently and
   * rejects conflicting specs under the same `volumeName`.
   */
  public async mountVolume(
    spec: S3RcloneSpec,
    options: { controller?: AbortController; source?: VolumeMountSource } = {},
  ): Promise<MountVolumeOutcome> {
    const { controller, source = 'job-definition' } = options;
    this.assertMountable(spec, controller);
    this.recordedSecrets.add(spec.accessKeyId);
    this.recordedSecrets.add(spec.secretAccessKey);

    const mountId = rcloneMountId(spec);
    const pendingUnmount = this.unmounting.get(spec.volumeName);
    if (pendingUnmount) await pendingUnmount.catch(() => undefined);

    const reused = await this.checkExistingMount(spec.volumeName, mountId);
    if (reused) return toMountOutcome(reused, true);

    try {
      const activeMount = await this.awaitSidecar(mountId, spec, source, controller);
      return toMountOutcome(activeMount, false);
    } catch (error) {
      if (controller?.signal.aborted) throw abortError(controller.signal);
      if (error instanceof RcloneVolumeConflictError) throw error;
      throw wrapMountError(this.options, spec, error);
    }
  }

  /** Flushes VFS writes and unmounts a single active volume by logical `volumeName`. */
  public async unmountVolume(volumeName: string): Promise<UnmountVolumeResult> {
    if (this.closed) throw new Error('rclone mount manager is shutting down');
    const inFlightUnmount = this.unmounting.get(volumeName);
    if (inFlightUnmount) return inFlightUnmount;

    const promise = this.performSingleUnmount(volumeName).finally(() => {
      this.unmounting.delete(volumeName);
    });
    this.unmounting.set(volumeName, promise);
    return promise;
  }

  /** Lists all active mounted volumes (including any running sidecars surviving a restart). */
  public async listMounts(): Promise<MountedVolumeView[]> {
    const recovered = await this.discoverUntracked();
    return [...this.active.values(), ...recovered]
      .map(toMountedVolumeView)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Re-adopts already-running sidecars for resumed operations so space watching and redaction stay active. */
  public async adoptMounts(specs: readonly S3RcloneSpec[]): Promise<void> {
    if (this.closed) return;
    for (const spec of specs) {
      if (this.active.has(spec.volumeName) || this.pending.has(spec.volumeName)) continue;
      this.recordedSecrets.add(spec.accessKeyId);
      this.recordedSecrets.add(spec.secretAccessKey);
      const layout = buildSidecarLayout({
        jobId: this.options.jobId,
        hostDir: this.options.hostDir,
        mountId: rcloneMountId(spec),
        volumeName: spec.volumeName,
        secrets: [spec.accessKeyId, spec.secretAccessKey],
        readonly: spec.readonly,
      });
      const adopted = await tryAdoptRunningSidecar(this.orchestration, layout);
      if (adopted) {
        this.active.set(spec.volumeName, adopted);
        this.spaceWatcher?.start();
      }
    }
  }

  /**
   * Aborts in-flight mounts, flushes dirty VFS writes across active and recovered
   * sidecars, stops every rclone sidecar, removes cache volumes and safe host
   * dirs, and returns sanitized flush error messages for the job result.
   */
  public async unmountAll(): Promise<RcloneUnmountReport> {
    this.closed = true;
    this.managerAbort.abort(new Error('rclone mount manager shutting down'));
    this.spaceWatcher?.stop();

    if (this.pending.size > 0) {
      await Promise.allSettled([...this.pending.values()].map((entry) => entry.promise));
    }
    if (this.unmounting.size > 0) await Promise.allSettled([...this.unmounting.values()]);

    const mounts = [...this.active.values()];
    this.active.clear();

    const knownSecrets = this.collectAllSecrets();
    const trackedNames = new Set(mounts.map((mount) => mount.volumeName));
    const recovered = await this.discoverUntracked(trackedNames, knownSecrets);

    const teardownCtx = this.teardownContext();
    const settled = await Promise.allSettled(
      [...mounts, ...recovered].map((mount) => teardownRcloneMount(mount, teardownCtx)),
    );
    const errors = collectTeardownErrors(settled, knownSecrets, this.options.reportNodeError);

    await sweepOrphanedSidecars(this.orchestration, this.options.jobId);
    await safeRemoveMountTree(path.join(this.options.hostDir, STAGING_VOLUMES_DIR), {
      allowLazyUnmount: true,
    });
    await safeRemoveMountTree(path.join(this.options.hostDir, 'rclone'), {
      allowLazyUnmount: true,
    });
    return { errors };
  }

  private async prepareStagingRoot(): Promise<string> {
    const localRoot = path.join(this.options.hostDir, STAGING_VOLUMES_DIR);
    await fs.mkdir(localRoot, { recursive: true });
    return this.orchestration.resolveHostPath(localRoot);
  }

  private async checkExistingMount(
    volumeName: string,
    mountId: string,
  ): Promise<ActiveRcloneMount | undefined> {
    const existing = this.active.get(volumeName);
    if (!existing) return undefined;
    if (!(await isSidecarHealthy(this.orchestration, existing))) {
      this.active.delete(volumeName);
      this.options.report?.('info', `Cloud volume "${volumeName}" disconnected; reconnecting`);
      await removeSidecarResources(this.orchestration, existing);
      return undefined;
    }
    if (existing.mountId !== mountId) {
      throw new RcloneVolumeConflictError(volumeName);
    }
    return existing;
  }

  private async performSingleUnmount(volumeName: string): Promise<UnmountVolumeResult> {
    const inFlightMount = this.pending.get(volumeName);
    if (inFlightMount) await inFlightMount.promise.catch(() => undefined);

    let mount = this.active.get(volumeName);
    if (!mount) {
      const recovered = await this.discoverUntracked();
      mount = recovered.find((candidate) => candidate.volumeName === volumeName);
    }
    if (!mount) throw new RcloneVolumeNotFoundError(volumeName);

    this.active.delete(volumeName);
    if (this.active.size === 0) this.spaceWatcher?.stop();

    const flushError = await teardownRcloneMount(mount, this.teardownContext());
    return {
      name: volumeName,
      flushed: !flushError,
      ...(flushError ? { flushError } : {}),
    };
  }

  private ensureSidecar(
    mountId: string,
    spec: S3RcloneSpec,
    source: VolumeMountSource,
  ): Promise<ActiveRcloneMount> {
    const inFlight = this.pending.get(spec.volumeName);
    if (inFlight) {
      if (inFlight.mountId !== mountId) {
        return Promise.reject(new RcloneVolumeConflictError(spec.volumeName));
      }
      return inFlight.promise;
    }

    const promise = resolveOrStartSidecar(this.launchContext(), {
      mountId,
      spec,
      source,
      trackedNames: new Set(this.active.keys()),
      knownSecrets: this.collectAllSecrets(),
    })
      .then((mount) => {
        if (this.closed) {
          void removeSidecarResources(this.orchestration, mount);
          throw new Error('rclone mount manager is shutting down');
        }
        this.active.set(spec.volumeName, mount);
        this.spaceWatcher?.start();
        return mount;
      })
      .finally(() => {
        this.pending.delete(spec.volumeName);
      });
    this.pending.set(spec.volumeName, { mountId, promise });
    return promise;
  }

  private launchContext(): SidecarLaunchContext {
    return {
      ...this.options,
      orchestration: this.orchestration,
      pullImage: this.pullImage,
      managerAbort: this.managerAbort,
      mountRetryAttempts: this.mountRetryAttempts,
      mountRetryBaseDelayMs: this.mountRetryBaseDelayMs,
    };
  }

  private teardownContext(): TeardownMountContext {
    return {
      orchestration: this.orchestration,
      config: this.options.config,
      stallTimeoutMs: this.flushStallTimeoutMs,
      maxWaitMs: this.flushMaxWaitMs,
      reclaimSpace: this.options.reclaimSpace,
      report: this.options.report,
      reportNodeError: this.options.reportNodeError,
    };
  }

  private discoverUntracked(
    trackedNames: ReadonlySet<string> = new Set(this.active.keys()),
    knownSecrets: readonly string[] = this.collectAllSecrets(),
  ): Promise<ActiveRcloneMount[]> {
    return discoverUntrackedSidecars(
      this.orchestration,
      this.options.jobId,
      this.options.hostDir,
      trackedNames,
      knownSecrets,
    );
  }

  private assertMountable(spec: S3RcloneSpec, controller?: AbortController): void {
    if (controller?.signal.aborted) throw abortError(controller.signal);
    if (this.closed) throw new Error('rclone mount manager is shutting down');
    if (!isValidVolumeName(spec.volumeName)) {
      throw new Error(`Invalid volume name "${spec.volumeName}"`);
    }
  }

  private awaitSidecar(
    mountId: string,
    spec: S3RcloneSpec,
    source: VolumeMountSource,
    controller?: AbortController,
  ): Promise<ActiveRcloneMount> {
    const promise = this.ensureSidecar(mountId, spec, source);
    return controller ? abortable(promise, controller.signal) : promise;
  }

  private collectAllSecrets(): string[] {
    const combined = new Set<string>(this.recordedSecrets);
    for (const secret of this.options.getJobSecrets?.() ?? []) {
      combined.add(secret);
    }
    return [...combined];
  }
}
