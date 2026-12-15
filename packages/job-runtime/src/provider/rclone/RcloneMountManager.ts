import path from 'node:path';
import { describeError, OperationError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { safeRemoveMountTree } from '../../host/safeRemoveMountTree.js';
import { abortable, abortError, sleep } from '../../utils/abort.js';
import {
  parseRcloneSizeBytes,
  type RcloneMountConfig,
  type RcloneMountReporter,
  type RcloneNodeErrorReporter,
  type RcloneSpaceReclaimer,
  type RcloneUnmountReport,
} from './rcloneConfig.js';
import { classifyRcloneError, sanitizeRcloneText } from './rcloneErrors.js';
import type { VerifyMountPropagationFn } from './rcloneMountProbe.js';
import {
  buildSidecarLayout,
  createRcAuth,
  discoverUntrackedSidecars,
  isSidecarHealthy,
  launchAndVerifySidecar,
  removeSidecarResources,
  sweepOrphanedSidecars,
  tryAdoptRunningSidecar,
  type ActiveRcloneMount,
} from './rcloneSidecar.js';
import { RcloneSpaceWatcher } from './rcloneSpaceWatcher.js';
import { collectTeardownErrors, teardownRcloneMount } from './rcloneTeardown.js';
import {
  buildCloudVolumeNodeError,
  formatUserMountError,
  formatUserMountRetryReason,
} from './rcloneUserErrors.js';
import { rcloneMountId, type S3RcloneSpec } from './rcloneVolumeSpec.js';

const READY_TIMEOUT_MS = 30_000;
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
 * cloud-backed job volumes. Each sidecar mounts its remote with `rshared`
 * propagation and hands back the host mount path for `JobVolumes` to bind into
 * unprivileged job containers via `rslave`.
 */
export class RcloneMountManager {
  private readonly active = new Map<string, ActiveRcloneMount>();
  private readonly pending = new Map<string, Promise<ActiveRcloneMount>>();
  private readonly managerAbort = new AbortController();
  private readonly spaceWatcher?: RcloneSpaceWatcher;
  private readonly mountRetryAttempts: number;
  private readonly mountRetryBaseDelayMs: number;
  private readonly flushStallTimeoutMs: number;
  private readonly flushMaxWaitMs: number;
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

  /** Ensures a live, verified rclone mount exists for `spec` and returns its host path. */
  public async ensureMount(
    spec: S3RcloneSpec,
    controller?: AbortController,
  ): Promise<string> {
    if (controller?.signal.aborted) throw abortError(controller.signal);
    if (this.closed) throw new Error('rclone mount manager is shutting down');

    const mountId = rcloneMountId(spec);
    try {
      const promise = this.ensureSidecar(mountId, spec);
      const activeMount = controller
        ? await abortable(promise, controller.signal)
        : await promise;
      return activeMount.hostDataDir;
    } catch (error) {
      if (controller?.signal.aborted) throw abortError(controller.signal);
      throw this.wrapMountError(spec, error);
    }
  }

  /** Re-adopts already-running sidecars for resumed operations so space watching and redaction stay active. */
  public async adoptMounts(specs: readonly S3RcloneSpec[]): Promise<void> {
    if (this.closed) return;
    for (const spec of specs) {
      const mountId = rcloneMountId(spec);
      if (this.active.has(mountId) || this.pending.has(mountId)) continue;
      const layout = buildSidecarLayout(
        this.options.jobId,
        this.options.hostDir,
        mountId,
        spec.volumeName,
        [spec.accessKeyId, spec.secretAccessKey],
      );
      const adopted = await tryAdoptRunningSidecar(this.orchestration, layout);
      if (adopted) {
        this.active.set(mountId, adopted);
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
      await Promise.allSettled([...this.pending.values()]);
    }

    const mounts = [...this.active.values()];
    this.active.clear();

    const knownSecrets = this.options.getJobSecrets?.() ?? [];
    const trackedIds = new Set(mounts.map((mount) => mount.mountId));
    const recovered = await discoverUntrackedSidecars(
      this.orchestration,
      this.options.jobId,
      this.options.hostDir,
      trackedIds,
      knownSecrets,
    );

    const teardownCtx = {
      orchestration: this.orchestration,
      config: this.options.config,
      stallTimeoutMs: this.flushStallTimeoutMs,
      maxWaitMs: this.flushMaxWaitMs,
      reclaimSpace: this.options.reclaimSpace,
      report: this.options.report,
      reportNodeError: this.options.reportNodeError,
    };
    const settled = await Promise.allSettled(
      [...mounts, ...recovered].map((mount) => teardownRcloneMount(mount, teardownCtx)),
    );
    const errors = collectTeardownErrors(settled, knownSecrets, this.options.reportNodeError);

    await sweepOrphanedSidecars(this.orchestration, this.options.jobId);
    await safeRemoveMountTree(path.join(this.options.hostDir, 'rclone'), {
      allowLazyUnmount: true,
    });
    return { errors };
  }

  private ensureSidecar(mountId: string, spec: S3RcloneSpec): Promise<ActiveRcloneMount> {
    const inFlight = this.pending.get(mountId);
    if (inFlight) return inFlight;

    const promise = this.resolveOrStartSidecar(mountId, spec)
      .then((mount) => {
        if (this.closed) {
          void removeSidecarResources(this.orchestration, mount);
          throw new Error('rclone mount manager is shutting down');
        }
        this.active.set(mountId, mount);
        this.spaceWatcher?.start();
        return mount;
      })
      .finally(() => {
        this.pending.delete(mountId);
      });
    this.pending.set(mountId, promise);
    return promise;
  }

  private async resolveOrStartSidecar(
    mountId: string,
    spec: S3RcloneSpec,
  ): Promise<ActiveRcloneMount> {
    const existing = this.active.get(mountId);
    if (existing) {
      if (await isSidecarHealthy(this.orchestration, existing)) return existing;
      this.active.delete(mountId);
      this.options.report?.('info', `Cloud volume "${spec.volumeName}" disconnected; reconnecting`);
      await removeSidecarResources(this.orchestration, existing);
    }

    const layout = buildSidecarLayout(
      this.options.jobId,
      this.options.hostDir,
      mountId,
      spec.volumeName,
      [spec.accessKeyId, spec.secretAccessKey],
    );
    const adopted = await tryAdoptRunningSidecar(this.orchestration, layout);
    if (adopted) {
      this.options.report?.('info', `Reconnected to cloud volume "${spec.volumeName}"`);
      return adopted;
    }

    this.options.report?.('process', `Mounting cloud volume "${spec.volumeName}"`);
    const mount = await this.startSidecarWithRetries(mountId, spec);
    this.options.report?.('success', `Mounted cloud volume "${spec.volumeName}"`);
    return mount;
  }

  private async startSidecarWithRetries(
    mountId: string,
    spec: S3RcloneSpec,
  ): Promise<ActiveRcloneMount> {
    const secrets = [spec.accessKeyId, spec.secretAccessKey];
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.mountRetryAttempts; attempt++) {
      try {
        return await this.startSidecarAttempt(mountId, spec);
      } catch (error) {
        lastError = error;
        if (this.managerAbort.signal.aborted) throw error;

        const kind = classifyRcloneError(error);
        if (kind === 'permanent' || attempt >= this.mountRetryAttempts) {
          throw error;
        }
        await this.prepareRetry({
          volumeName: spec.volumeName,
          kind,
          attempt,
          error,
          secrets,
        });
      }
    }

    throw lastError;
  }

  private async prepareRetry(context: {
    volumeName: string;
    kind: 'out_of_space' | 'transient';
    attempt: number;
    error: unknown;
    secrets: readonly string[];
  }): Promise<void> {
    const { volumeName, kind, attempt, error, secrets } = context;
    const rawReason = sanitizeRcloneText(describeError(error), secrets);
    void this.options.reportNodeError?.(
      buildCloudVolumeNodeError({
        errorType: 'cloudVolumeMount',
        errorName: 'CloudVolumeMountRetry',
        message: `Mount attempt ${attempt}/${this.mountRetryAttempts} failed for cloud volume "${volumeName}"`,
        error,
        secrets,
      }),
    );
    const userReason = formatUserMountRetryReason(rawReason);
    this.options.report?.(
      'info',
      `Mount attempt ${attempt}/${this.mountRetryAttempts} for cloud volume "${volumeName}" failed (${userReason}); retrying`,
    );
    if (kind === 'out_of_space' && this.options.reclaimSpace) {
      await this.options.reclaimSpace({ forceEvictOne: true }).catch(() => undefined);
    }
    const delayMs = this.mountRetryBaseDelayMs * 2 ** (attempt - 1);
    if (delayMs > 0) await sleep(delayMs, this.managerAbort.signal);
  }

  private async startSidecarAttempt(
    mountId: string,
    spec: S3RcloneSpec,
  ): Promise<ActiveRcloneMount> {
    if (this.managerAbort.signal.aborted) throw abortError(this.managerAbort.signal);

    await this.reclaimBeforeMount();
    await this.pullImage(this.options.config.image, { controller: this.managerAbort });
    if (this.options.config.allowPrivateEndpoints) {
      await this.orchestration.createNetwork('NOSANA_GATEWAY', this.managerAbort);
    }

    const rcAuth = createRcAuth();
    const secrets = [spec.accessKeyId, spec.secretAccessKey, rcAuth.pass];
    const layout = buildSidecarLayout(
      this.options.jobId,
      this.options.hostDir,
      mountId,
      spec.volumeName,
      secrets,
    );
    return launchAndVerifySidecar({
      orchestration: this.orchestration,
      jobId: this.options.jobId,
      mountId,
      spec,
      config: this.options.config,
      layout,
      rcAuth,
      readyTimeoutMs: READY_TIMEOUT_MS,
      controller: this.managerAbort,
      verifyMountPropagation: this.options.verifyMountPropagation,
    });
  }

  private async reclaimBeforeMount(): Promise<void> {
    if (!this.options.reclaimSpace) return;
    const neededBytes = parseRcloneSizeBytes(this.options.config.cacheMaxSize);
    await this.options.reclaimSpace({ neededBytes }).catch((error) => {
      console.warn(
        `Proactive disk reclamation before rclone mount failed: ${describeError(error)}`,
      );
    });
  }

  private wrapMountError(spec: S3RcloneSpec, error: unknown): unknown {
    const secrets = [spec.accessKeyId, spec.secretAccessKey];
    const rawMessage = sanitizeRcloneText(describeError(error), secrets);
    void this.options.reportNodeError?.(
      buildCloudVolumeNodeError({
        errorType: 'cloudVolumeMount',
        errorName: error instanceof Error ? error.name : 'CloudVolumeMountError',
        message: `Failed to mount cloud volume "${spec.volumeName}"`,
        error,
        secrets,
      }),
    );
    const wrapped = new Error(formatUserMountError(spec.volumeName, rawMessage));
    this.options.report?.('error', wrapped.message);
    return OperationError.wrap(wrapped, 'resource-error');
  }
}
