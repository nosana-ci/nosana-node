import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { abortError } from '../../utils/abort.js';
import type {
  VolumeAttachment,
  VolumeAttachmentKind,
} from '../cloudVolumes/volumeAttachments.js';
import {
  RcloneShuttingDownError,
  RcloneVolumeConflictError,
  RcloneVolumeNotFoundError,
  type RcloneMountManagerOptions,
  type RcloneUnmountReport,
  type UnmountVolumeResult,
} from './rcloneConfig.js';
import { recordLiveAttachments } from './liveAttachmentsRecord.js';
import { removeSidecarResources } from './rcloneSidecar.js';
import {
  awaitMountWithAbort,
  buildLaunchContext,
  resolveOrStartSidecar,
} from './rcloneSidecarLauncher.js';
import type { ActiveRcloneMount } from './rcloneSidecarLayout.js';
import { discoverUntrackedSidecars, isSidecarHealthy } from './rcloneSidecarRecovery.js';
import { RcloneSpaceWatcher } from './rcloneSpaceWatcher.js';
import {
  buildTeardownContext,
  teardownAllRcloneMounts,
  teardownRcloneMount,
} from './rcloneTeardown.js';
import { rcloneMountId, type S3RcloneSpec } from './rcloneVolumeSpec.js';

const OUT_OF_SPACE_POLL_MS = 15_000;

export type { RcloneMountManagerOptions };

/** Who asks for a volume's sidecar, and where operations see the volume once it serves. */
export type SidecarMountRequest = {
  requester: VolumeAttachmentKind;
  attachments: readonly VolumeAttachment[];
  controller?: AbortController;
};

/**
 * Runs the hardened, node-controlled `rclone/rclone` sidecar of each of a
 * job's cloud volumes, one per volume name, and records where the job's
 * operations see each volume. It neither decides those attachments nor
 * changes running containers: `JobCloudVolumes` does both, and serializes the
 * changes to each name, which this class relies on.
 */
export class RcloneMountManager {
  private readonly active = new Map<string, ActiveRcloneMount>();
  private readonly pending = new Map<
    string,
    { mountId: string; promise: Promise<ActiveRcloneMount> }
  >();
  private readonly unmounting = new Set<string>();
  private readonly recordedSecrets = new Set<string>();
  private readonly managerAbort = new AbortController();
  private readonly spaceWatcher?: RcloneSpaceWatcher;
  private closed = false;

  constructor(
    private readonly orchestration: ContainerOrchestrationInterface,
    private readonly pullImage: (
      image: string,
      options?: { controller?: AbortController },
    ) => Promise<void>,
    private readonly options: RcloneMountManagerOptions,
  ) {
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

  /** The volumes served now, adopting sidecars an earlier job-runtime process left running. */
  public async list(): Promise<ActiveRcloneMount[]> {
    await this.adoptUntrackedSidecars();
    return [...this.active.values()].sort((a, b) => a.volumeName.localeCompare(b.volumeName));
  }

  /** The volume served under `volumeName`, if any. */
  public async find(volumeName: string): Promise<ActiveRcloneMount | undefined> {
    await this.adoptUntrackedSidecars();
    return this.active.get(volumeName);
  }

  /** Names served, being started or being taken down: each counts towards a job's cap. */
  public volumeNames(): Set<string> {
    return new Set([...this.active.keys(), ...this.pending.keys(), ...this.unmounting]);
  }

  /**
   * A healthy sidecar serving `spec` under its name, the running one or a new
   * one, recorded with `request.attachments` as the volume's attachments. One
   * serving the name with another configuration is a conflict, for the caller
   * to resolve first; one found dead is replaced.
   */
  public async mount(
    spec: S3RcloneSpec,
    request: SidecarMountRequest,
  ): Promise<ActiveRcloneMount> {
    if (request.controller?.signal.aborted) throw abortError(request.controller.signal);
    if (this.closed) throw new RcloneShuttingDownError();
    this.recordSecrets([spec.accessKeyId, spec.secretAccessKey]);
    await this.adoptUntrackedSidecars();

    const mountId = rcloneMountId(spec);
    const running = await this.healthyMount(spec.volumeName, mountId);
    if (!running) {
      const promise =
        this.pending.get(spec.volumeName)?.promise ??
        this.startTracked(mountId, spec, request.attachments);
      await awaitMountWithAbort(this.options, promise, spec, request.requester, request.controller);
    }
    return this.setAttachments(spec.volumeName, request.attachments);
  }

  /** Records where operations see the volume served under `volumeName`. */
  public async setAttachments(
    volumeName: string,
    attachments: readonly VolumeAttachment[],
  ): Promise<ActiveRcloneMount> {
    const mount = this.active.get(volumeName);
    if (!mount) throw new RcloneVolumeNotFoundError(volumeName);
    await recordLiveAttachments(mount.localRcDir, attachments);
    const updated = { ...mount, attachments };
    this.active.set(volumeName, updated);
    return updated;
  }

  /**
   * Flushes VFS writeback and tears down the sidecar serving `volumeName`.
   * Writes through file handles left open after flush finishes may not be uploaded.
   */
  public async unmount(volumeName: string): Promise<UnmountVolumeResult> {
    if (this.closed) throw new RcloneShuttingDownError();
    await this.adoptUntrackedSidecars();
    const mount = this.active.get(volumeName);
    if (!mount) throw new RcloneVolumeNotFoundError(volumeName);

    this.active.delete(volumeName);
    this.unmounting.add(volumeName);
    if (this.active.size === 0) this.spaceWatcher?.stop();
    try {
      const flushError = await teardownRcloneMount(
        mount,
        buildTeardownContext(this.orchestration, this.options),
      );
      return { name: volumeName, flushed: !flushError, ...(flushError ? { flushError } : {}) };
    } finally {
      this.unmounting.delete(volumeName);
    }
  }

  /** Flushes and tears down every active and recovered sidecar at job end. */
  public async unmountAll(): Promise<RcloneUnmountReport> {
    this.closed = true;
    this.managerAbort.abort(new RcloneShuttingDownError());
    this.spaceWatcher?.stop();

    if (this.pending.size > 0) {
      await Promise.allSettled([...this.pending.values()].map((entry) => entry.promise));
    }

    const mounts = [...this.active.values()];
    const trackedNames = this.volumeNames();
    this.active.clear();

    return teardownAllRcloneMounts({
      jobId: this.options.jobId,
      hostDir: this.options.hostDir,
      mounts,
      trackedNames,
      knownSecrets: this.collectAllSecrets(),
      ctx: buildTeardownContext(this.orchestration, this.options),
    });
  }

  /** The healthy sidecar serving `volumeName` with `mountId`, clearing away a dead one. */
  private async healthyMount(
    volumeName: string,
    mountId: string,
  ): Promise<ActiveRcloneMount | undefined> {
    const existing = this.pending.get(volumeName) ?? this.active.get(volumeName);
    if (existing && existing.mountId !== mountId) {
      throw new RcloneVolumeConflictError(volumeName);
    }
    const mount = this.active.get(volumeName);
    if (!mount) return undefined;
    if (await isSidecarHealthy(this.orchestration, mount)) return mount;

    this.active.delete(volumeName);
    this.options.report?.('info', `Cloud volume "${volumeName}" disconnected; reconnecting`);
    await removeSidecarResources(this.orchestration, mount);
    return undefined;
  }

  private startTracked(
    mountId: string,
    spec: S3RcloneSpec,
    attachments: readonly VolumeAttachment[],
  ): Promise<ActiveRcloneMount> {
    const launchCtx = buildLaunchContext(
      this.orchestration,
      this.pullImage,
      this.managerAbort,
      this.options,
    );
    const promise = resolveOrStartSidecar(launchCtx, { mountId, spec, attachments })
      .then((mount) => {
        if (this.closed) {
          void removeSidecarResources(this.orchestration, mount);
          throw new RcloneShuttingDownError();
        }
        this.track(mount);
        return mount;
      })
      .finally(() => {
        this.pending.delete(spec.volumeName);
      });
    this.pending.set(spec.volumeName, { mountId, promise });
    return promise;
  }

  private async adoptUntrackedSidecars(): Promise<void> {
    if (this.closed) return;
    const recovered = await discoverUntrackedSidecars(
      this.orchestration,
      this.options.jobId,
      this.options.hostDir,
      this.volumeNames(),
      this.collectAllSecrets(),
    );
    for (const mount of recovered) {
      if (this.volumeNames().has(mount.volumeName)) continue;
      this.recordSecrets(mount.secrets);
      this.track(mount);
    }
  }

  private track(mount: ActiveRcloneMount): void {
    this.active.set(mount.volumeName, mount);
    this.spaceWatcher?.start();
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
