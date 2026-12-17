import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { abortError } from '../../utils/abort.js';
import {
  DEFAULT_MAX_HOT_VOLUMES,
  RcloneShuttingDownError,
  RcloneVolumeConflictError,
  RcloneVolumeNotFoundError,
  type MountedVolumeView,
  type MountVolumeOutcome,
  type RcloneMountManagerOptions,
  type RcloneUnmountReport,
  type UnmountVolumeResult,
  type VolumeMountSource,
} from './rcloneConfig.js';
import {
  assertHotVolumeReservation,
  type RcloneOpMountTarget,
} from './rcloneOpTargets.js';
import { removeSidecarResources } from './rcloneSidecar.js';
import {
  awaitMountWithAbort,
  buildLaunchContext,
  resolveOrStartSidecar,
} from './rcloneSidecarLauncher.js';
import {
  isApiTrackingKey,
  mountTrackingKey,
  toMountedVolumeView,
  toMountOutcome,
  type ActiveRcloneMount,
} from './rcloneSidecarLayout.js';
import {
  adoptDefinitionSidecars,
  discoverUntrackedSidecars,
  isSidecarHealthy,
} from './rcloneSidecarRecovery.js';
import { RcloneSpaceWatcher } from './rcloneSpaceWatcher.js';
import {
  createStagingRootController,
  KeyedAsyncLock,
  type StagingCapability,
  type StagingRootController,
} from './rcloneStagingCapability.js';
import {
  buildTeardownContext,
  teardownAllRcloneMounts,
  teardownRcloneMount,
} from './rcloneTeardown.js';
import { isValidVolumeName, rcloneMountId, type S3RcloneSpec } from './rcloneVolumeSpec.js';

const OUT_OF_SPACE_POLL_MS = 15_000;

export type { RcloneMountManagerOptions };

/**
 * Manages hardened node-controlled `rclone/rclone` sidecar containers for
 * cloud-backed job volumes. `job-definition` volumes mount into isolated per-mount
 * directories; dynamic Job API volumes mount into `<hostDir>/volumes/<name>` so
 * they propagate live into every container's `/mnt/nosana/volumes` (`ro,rslave`).
 */
export class RcloneMountManager {
  private readonly active = new Map<string, ActiveRcloneMount>();
  private readonly pending = new Map<
    string,
    { mountId: string; ops: readonly RcloneOpMountTarget[]; promise: Promise<ActiveRcloneMount> }
  >();
  private readonly unmounting = new Set<string>();
  private readonly reservedApiOps = new Map<string, readonly RcloneOpMountTarget[]>();
  private readonly keyLock = new KeyedAsyncLock();
  private readonly staging: StagingRootController;
  private readonly recordedSecrets = new Set<string>();
  private readonly managerAbort = new AbortController();
  private readonly spaceWatcher?: RcloneSpaceWatcher;
  private readonly maxHotVolumes: number;
  private closed = false;

  constructor(
    private readonly orchestration: ContainerOrchestrationInterface,
    private readonly pullImage: (
      image: string,
      options?: { controller?: AbortController },
    ) => Promise<void>,
    private readonly options: RcloneMountManagerOptions,
  ) {
    this.maxHotVolumes = options.maxHotVolumes ?? DEFAULT_MAX_HOT_VOLUMES;
    this.staging = createStagingRootController({
      orchestration,
      pullImage: (img) => pullImage(img, { controller: this.managerAbort }),
      jobId: options.jobId,
      hostDir: options.hostDir,
      image: options.config.image,
      teeRuntime: options.teeRuntime,
      checkStagingSupport: options.checkStagingSupport,
    });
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

  /** Returns whether this node/runtime can propagate live hot volumes into containers. */
  public getStagingCapability(): Promise<StagingCapability> {
    return this.staging.getCapability();
  }

  /** Ensures `<hostDir>/volumes[/<opDirKey>]` exists and returns its host path, or `undefined` when unsupported. */
  public ensureStagingRoot(opId?: string, opTeeRuntime?: string): Promise<string | undefined> {
    return opId
      ? this.staging.ensureOpRoot(opId, opTeeRuntime)
      : this.staging.ensureRoot(opTeeRuntime);
  }

  /** Ensures a live, verified job-definition rclone mount exists for `spec` and returns its host path. */
  public async ensureMount(
    spec: S3RcloneSpec,
    controller?: AbortController,
  ): Promise<string> {
    const outcome = await this.mountVolume(spec, { controller, source: 'job-definition' });
    return outcome.hostDataDir;
  }

  /**
   * Unified mount path for both job-definition (`op.args.volumes`) and dynamic
   * Job API volumes. Deduplicates concurrent identical requests, rejects
   * conflicting specs under the same API volume name, and enforces per-job caps.
   */
  public async mountVolume(
    spec: S3RcloneSpec,
    options: { controller?: AbortController; source?: VolumeMountSource } = {},
  ): Promise<MountVolumeOutcome> {
    const { controller, source = 'job-definition' } = options;
    this.assertMountableSync(spec, source, controller);
    if (source === 'api') await this.staging.assertSupported();
    this.recordSecrets([spec.accessKeyId, spec.secretAccessKey]);

    const mountId = rcloneMountId(spec);
    const key = mountTrackingKey(source, spec.volumeName, mountId);

    const existingPromise = this.joinInFlightMount(key, spec.volumeName, mountId);
    if (existingPromise) {
      return toMountOutcome(
        await awaitMountWithAbort(this.options, existingPromise, spec, source, controller),
        false,
      );
    }

    return this.keyLock.run(key, () => this.mountLocked(key, mountId, spec, source, controller));
  }

  /**
   * Flushes VFS writeback and tears down an API hot-mounted volume by `volumeName`.
   * Writes through file handles left open after flush finishes may not be uploaded.
   */
  public async unmountVolume(volumeName: string): Promise<UnmountVolumeResult> {
    if (this.closed) throw new RcloneShuttingDownError();
    await this.staging.assertSupported();
    const key = mountTrackingKey('api', volumeName, '');

    return this.keyLock.run(key, async () => {
      await this.adoptRecoveredApiSidecars();
      const mount = this.active.get(key);
      if (!mount) throw new RcloneVolumeNotFoundError(volumeName);
      this.unmounting.add(key);
      this.active.delete(key);
      if (this.active.size === 0) this.spaceWatcher?.stop();
      try {
        const flushError = await teardownRcloneMount(
          mount,
          buildTeardownContext(this.orchestration, this.options),
        );
        return { name: volumeName, flushed: !flushError, ...(flushError ? { flushError } : {}) };
      } finally {
        this.unmounting.delete(key);
      }
    });
  }

  /** Lists all active API hot-mounted volumes, adopting recovered running sidecars into tracking. */
  public async listMounts(): Promise<MountedVolumeView[]> {
    await this.staging.assertSupported();
    await this.adoptRecoveredApiSidecars();
    return [...this.active.values()]
      .filter((mount) => mount.source === 'api')
      .map(toMountedVolumeView)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Re-adopts already-running job-definition sidecars so space watching and redaction stay active. */
  public async adoptMounts(specs: readonly S3RcloneSpec[]): Promise<void> {
    if (this.closed) return;
    for (const spec of specs) this.recordSecrets([spec.accessKeyId, spec.secretAccessKey]);
    const adopted = await adoptDefinitionSidecars({
      orchestration: this.orchestration,
      jobId: this.options.jobId,
      hostDir: this.options.hostDir,
      specs,
      skipKeys: this.allTrackedKeys(),
    });
    for (const { key, mount } of adopted) {
      this.active.set(key, mount);
      this.spaceWatcher?.start();
    }
  }

  /** Flushes and tears down every active and recovered sidecar (definition and API) at job end. */
  public async unmountAll(): Promise<RcloneUnmountReport> {
    this.closed = true;
    this.managerAbort.abort(new RcloneShuttingDownError());
    this.spaceWatcher?.stop();

    if (this.pending.size > 0) {
      await Promise.allSettled([...this.pending.values()].map((entry) => entry.promise));
    }
    await this.keyLock.drainAll();

    const mounts = [...this.active.values()];
    const trackedKeys = this.allTrackedKeys();
    this.active.clear();

    return teardownAllRcloneMounts({
      jobId: this.options.jobId,
      hostDir: this.options.hostDir,
      mounts,
      trackedKeys,
      knownSecrets: this.collectAllSecrets(),
      ctx: buildTeardownContext(this.orchestration, this.options),
    });
  }

  private async mountLocked(
    key: string,
    mountId: string,
    spec: S3RcloneSpec,
    source: VolumeMountSource,
    controller?: AbortController,
  ): Promise<MountVolumeOutcome> {
    const inFlight = this.joinInFlightMount(key, spec.volumeName, mountId);
    if (inFlight) {
      const mount = await awaitMountWithAbort(this.options, inFlight, spec, source, controller);
      return toMountOutcome(mount, false);
    }

    const reused = await this.reuseOrReserveApiSlot(key, mountId, spec, source);
    if (reused) return toMountOutcome(reused, true);

    try {
      const promise = this.startTrackedSidecar(key, mountId, spec, source);
      const mount = await awaitMountWithAbort(this.options, promise, spec, source, controller);
      return toMountOutcome(mount, false);
    } finally {
      this.reservedApiOps.delete(key);
    }
  }

  private async reuseOrReserveApiSlot(
    key: string,
    mountId: string,
    spec: S3RcloneSpec,
    source: VolumeMountSource,
  ): Promise<ActiveRcloneMount | undefined> {
    const reused = await this.checkHealthyOrReset(key, spec.volumeName, mountId);
    if (reused || source !== 'api') return reused;

    await this.adoptRecoveredApiSidecars();
    const adopted = await this.checkHealthyOrReset(key, spec.volumeName, mountId);
    if (adopted) return adopted;
    this.reserveHotVolumeSlot(key, spec.volumeName, spec.ops ?? []);
    return undefined;
  }

  private assertMountableSync(
    spec: S3RcloneSpec,
    source: VolumeMountSource,
    controller?: AbortController,
  ): void {
    if (controller?.signal.aborted) throw abortError(controller.signal);
    if (this.closed) throw new RcloneShuttingDownError();
    if (source === 'api' && !isValidVolumeName(spec.volumeName)) {
      throw new Error(`Invalid volume name "${spec.volumeName}"`);
    }
  }

  private reserveHotVolumeSlot(
    key: string,
    volumeName: string,
    incomingOps: readonly RcloneOpMountTarget[],
  ): void {
    assertHotVolumeReservation({
      key,
      volumeName,
      incomingOps,
      maxHotVolumes: this.maxHotVolumes,
      existingEntries: [
        ...[...this.reservedApiOps].map(([k, ops]) => ({ key: k, ops })),
        ...[...this.active].filter(([, m]) => m.source === 'api').map(([k, m]) => ({ key: k, ops: m.ops })),
        ...[...this.pending].filter(([k]) => isApiTrackingKey(k)).map(([k, e]) => ({ key: k, ops: e.ops })),
      ],
    });
    this.reservedApiOps.set(key, incomingOps);
  }

  private joinInFlightMount(key: string, volumeName: string, mountId: string): Promise<ActiveRcloneMount> | undefined {
    const inFlight = this.pending.get(key);
    if (!inFlight) return undefined;
    if (inFlight.mountId !== mountId) throw new RcloneVolumeConflictError(volumeName);
    return inFlight.promise;
  }

  private async checkHealthyOrReset(key: string, volumeName: string, mountId: string): Promise<ActiveRcloneMount | undefined> {
    const existing = this.active.get(key);
    if (!existing) return undefined;
    if (!(await isSidecarHealthy(this.orchestration, existing))) {
      this.active.delete(key);
      this.options.report?.('info', `Cloud volume "${volumeName}" disconnected; reconnecting`);
      await removeSidecarResources(this.orchestration, existing);
      return undefined;
    }
    if (existing.mountId !== mountId) throw new RcloneVolumeConflictError(volumeName);
    return existing;
  }

  private startTrackedSidecar(
    key: string,
    mountId: string,
    spec: S3RcloneSpec,
    source: VolumeMountSource,
  ): Promise<ActiveRcloneMount> {
    const launchCtx = buildLaunchContext(
      this.orchestration,
      this.pullImage,
      this.managerAbort,
      this.options,
    );
    const promise = resolveOrStartSidecar(launchCtx, {
      mountId,
      spec,
      source,
      trackedKeys: this.allTrackedKeys(),
      knownSecrets: this.collectAllSecrets(),
    })
      .then((mount) => {
        if (this.closed) {
          void removeSidecarResources(this.orchestration, mount);
          throw new RcloneShuttingDownError();
        }
        this.active.set(key, mount);
        this.spaceWatcher?.start();
        return mount;
      })
      .finally(() => {
        this.pending.delete(key);
      });
    this.pending.set(key, { mountId, ops: spec.ops ?? [], promise });
    return promise;
  }

  private async adoptRecoveredApiSidecars(): Promise<void> {
    const recovered = await discoverUntrackedSidecars(
      this.orchestration,
      this.options.jobId,
      this.options.hostDir,
      this.allTrackedKeys(),
      this.collectAllSecrets(),
    );
    for (const mount of recovered) {
      if (mount.source !== 'api') continue;
      const key = mountTrackingKey('api', mount.volumeName, mount.mountId);
      if (this.unmounting.has(key) || this.active.has(key) || this.pending.has(key)) continue;
      this.recordSecrets(mount.secrets);
      this.active.set(key, mount);
      this.spaceWatcher?.start();
    }
  }

  private allTrackedKeys(): Set<string> {
    return new Set([...this.active.keys(), ...this.pending.keys(), ...this.unmounting]);
  }

  private recordSecrets(secrets: readonly string[]): void {
    for (const secret of secrets) if (secret) this.recordedSecrets.add(secret);
  }

  private collectAllSecrets(): string[] {
    const combined = new Set<string>(this.recordedSecrets);
    for (const secret of this.options.getJobSecrets?.() ?? []) combined.add(secret);
    return [...combined];
  }
}
