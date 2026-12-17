import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { abortError } from '../../utils/abort.js';
import {
  DEFAULT_MAX_HOT_VOLUMES,
  RcloneShuttingDownError,
  RcloneVolumeBusyError,
  RcloneVolumeConflictError,
  RcloneVolumeLimitError,
  RcloneVolumeNotFoundError,
  type MountedVolumeView,
  type MountVolumeOutcome,
  type RcloneMountManagerOptions,
  type RcloneUnmountReport,
  type UnmountVolumeResult,
  type VolumeMountSource,
} from './rcloneConfig.js';
import { removeSidecarResources } from './rcloneSidecar.js';
import {
  awaitMountWithAbort,
  resolveOrStartSidecar,
  type SidecarLaunchContext,
} from './rcloneSidecarLauncher.js';
import {
  mountTrackingKey,
  toMountedVolumeView,
  toMountOutcome,
  type ActiveRcloneMount,
} from './rcloneSidecarLayout.js';
import {
  adoptDefinitionSidecars,
  discoverUntrackedSidecars,
  isSidecarHealthy,
  readVfsOpenFileCount,
} from './rcloneSidecarRecovery.js';
import { RcloneSpaceWatcher } from './rcloneSpaceWatcher.js';
import {
  checkStagingCapability,
  KeyedAsyncLock,
  StagingRootController,
  type StagingCapability,
} from './rcloneStagingCapability.js';
import {
  teardownAllRcloneMounts,
  teardownRcloneMount,
  type TeardownMountContext,
} from './rcloneTeardown.js';
import { isValidVolumeName, rcloneMountId, type S3RcloneSpec } from './rcloneVolumeSpec.js';

const MOUNT_RETRY_ATTEMPTS = 3;
const MOUNT_RETRY_BASE_DELAY_MS = 1_000;
const FLUSH_STALL_TIMEOUT_MS = 60_000;
const FLUSH_MAX_WAIT_MS = 30 * 60_000;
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
    { mountId: string; promise: Promise<ActiveRcloneMount> }
  >();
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
    this.staging = new StagingRootController(
      orchestration,
      options.hostDir,
      options.checkStagingSupport ??
        ((dir) => checkStagingCapability(dir, { teeRuntime: options.teeRuntime })),
    );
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

  /** Ensures `<hostDir>/volumes` exists and returns its host path, or `undefined` when unsupported. */
  public ensureStagingRoot(): Promise<string | undefined> {
    return this.staging.ensureRoot();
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
      const activeMount = await awaitMountWithAbort(
        this.options,
        existingPromise,
        spec,
        source,
        controller,
      );
      return toMountOutcome(activeMount, false);
    }

    return this.keyLock.run(key, async () => {
      const reused = await this.checkHealthyOrReset(key, spec.volumeName, mountId);
      if (reused) return toMountOutcome(reused, true);
      if (source === 'api') this.assertHotVolumeLimit();

      const promise = this.startTrackedSidecar(key, mountId, spec, source);
      const activeMount = await awaitMountWithAbort(
        this.options,
        promise,
        spec,
        source,
        controller,
      );
      return toMountOutcome(activeMount, false);
    });
  }

  /**
   * Flushes VFS writes and unmounts an API hot-mounted volume by `volumeName`.
   * Rejects with `RcloneVolumeBusyError` when open file handles exist unless `force` is true.
   */
  public async unmountVolume(
    volumeName: string,
    options: { force?: boolean } = {},
  ): Promise<UnmountVolumeResult> {
    if (this.closed) throw new RcloneShuttingDownError();
    await this.staging.assertSupported();
    const key = mountTrackingKey('api', volumeName, '');

    return this.keyLock.run(key, async () => {
      const mount = await this.findApiMountForUnmount(key, volumeName);
      if (!mount) throw new RcloneVolumeNotFoundError(volumeName);

      if (!options.force) {
        const openFiles = await readVfsOpenFileCount(mount);
        if (openFiles > 0) throw new RcloneVolumeBusyError(volumeName, openFiles);
      }

      this.active.delete(key);
      if (this.active.size === 0) this.spaceWatcher?.stop();

      const flushError = await teardownRcloneMount(mount, this.teardownContext());
      return {
        name: volumeName,
        flushed: !flushError,
        ...(flushError ? { flushError } : {}),
      };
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
      skipKeys: new Set([...this.active.keys(), ...this.pending.keys()]),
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
    const trackedKeys = new Set(this.active.keys());
    this.active.clear();

    return teardownAllRcloneMounts({
      jobId: this.options.jobId,
      hostDir: this.options.hostDir,
      mounts,
      trackedKeys,
      knownSecrets: this.collectAllSecrets(),
      ctx: this.teardownContext(),
    });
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

  private assertHotVolumeLimit(): void {
    const apiCount = [...this.active.values()].filter((m) => m.source === 'api').length;
    if (apiCount >= this.maxHotVolumes) throw new RcloneVolumeLimitError(this.maxHotVolumes);
  }

  private joinInFlightMount(
    key: string,
    volumeName: string,
    mountId: string,
  ): Promise<ActiveRcloneMount> | undefined {
    const inFlight = this.pending.get(key);
    if (!inFlight) return undefined;
    if (inFlight.mountId !== mountId) throw new RcloneVolumeConflictError(volumeName);
    return inFlight.promise;
  }

  private async checkHealthyOrReset(
    key: string,
    volumeName: string,
    mountId: string,
  ): Promise<ActiveRcloneMount | undefined> {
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
    const trackedKeys = new Set([...this.active.keys(), ...this.pending.keys()]);
    const promise = resolveOrStartSidecar(this.launchContext(), {
      mountId,
      spec,
      source,
      trackedKeys,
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
    this.pending.set(key, { mountId, promise });
    return promise;
  }

  private async findApiMountForUnmount(
    key: string,
    volumeName: string,
  ): Promise<ActiveRcloneMount | undefined> {
    const active = this.active.get(key);
    if (active) return active;
    const recovered = await this.discoverUntracked();
    return recovered.find((c) => c.source === 'api' && c.volumeName === volumeName);
  }

  private async adoptRecoveredApiSidecars(): Promise<void> {
    const tracked = new Set([...this.active.keys(), ...this.pending.keys()]);
    const recovered = await this.discoverUntracked(tracked);
    for (const mount of recovered) {
      if (mount.source !== 'api') continue;
      const key = mountTrackingKey('api', mount.volumeName, mount.mountId);
      this.recordSecrets(mount.secrets);
      this.active.set(key, mount);
      this.spaceWatcher?.start();
    }
  }

  private launchContext(): SidecarLaunchContext {
    return {
      ...this.options,
      orchestration: this.orchestration,
      pullImage: this.pullImage,
      managerAbort: this.managerAbort,
      mountRetryAttempts: this.options.mountRetryAttempts ?? MOUNT_RETRY_ATTEMPTS,
      mountRetryBaseDelayMs: this.options.mountRetryBaseDelayMs ?? MOUNT_RETRY_BASE_DELAY_MS,
    };
  }

  private teardownContext(): TeardownMountContext {
    return {
      orchestration: this.orchestration,
      config: this.options.config,
      stallTimeoutMs: this.options.flushStallTimeoutMs ?? FLUSH_STALL_TIMEOUT_MS,
      maxWaitMs: this.options.flushMaxWaitMs ?? FLUSH_MAX_WAIT_MS,
      reclaimSpace: this.options.reclaimSpace,
      report: this.options.report,
      reportNodeError: this.options.reportNodeError,
    };
  }

  private discoverUntracked(
    trackedKeys: ReadonlySet<string> = new Set(this.active.keys()),
  ): Promise<ActiveRcloneMount[]> {
    return discoverUntrackedSidecars(
      this.orchestration,
      this.options.jobId,
      this.options.hostDir,
      trackedKeys,
      this.collectAllSecrets(),
    );
  }

  private recordSecrets(secrets: readonly string[]): void {
    for (const secret of secrets) {
      if (secret) this.recordedSecrets.add(secret);
    }
  }

  private collectAllSecrets(): string[] {
    const combined = new Set<string>(this.recordedSecrets);
    for (const secret of this.options.getJobSecrets?.() ?? []) combined.add(secret);
    return [...combined];
  }
}
