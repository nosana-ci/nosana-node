import { MAX_VOLUMES_PER_JOB } from '@nosana/types';

import { KeyedAsyncLock } from '../../utils/KeyedAsyncLock.js';
import type { CloudVolumeMounter, DefinitionCloudVolume } from '../ports.js';
import {
  RcloneVolumeConflictError,
  RcloneVolumeNotFoundError,
  type RcloneNodeErrorReporter,
  type UnmountVolumeResult,
} from '../rclone/rcloneConfig.js';
import type { RcloneMountManager } from '../rclone/RcloneMountManager.js';
import { toMountedVolumeView, type ActiveRcloneMount } from '../rclone/rcloneSidecarLayout.js';
import { buildCloudVolumeNodeError } from '../rclone/rcloneUserErrors.js';
import { rcloneMountId, type S3RcloneSpec } from '../rclone/rcloneVolumeSpec.js';
import type { ContainerVolumeBinds } from '../volumeBinds/ContainerVolumeBinds.js';
import {
  findOverlappingTarget,
  haveSameTargets,
  withAttachment,
  withoutOp,
  type MountedVolumeView,
  type OpVolumeTarget,
  type VolumeAttachment,
} from './volumeAttachments.js';

/** Raised when a live mount would take a job past its cap on cloud volumes. */
export class CloudVolumeLimitError extends Error {
  constructor(maxVolumes: number) {
    super(`Per-job cloud volume limit reached: a job can have at most ${maxVolumes} cloud volumes`);
    this.name = 'CloudVolumeLimitError';
  }
}

/** Raised for a live change on a node that cannot change mounts in running containers. */
export class LiveVolumeChangesUnsupportedError extends Error {
  constructor() {
    super('This node cannot mount volumes into running containers');
    this.name = 'LiveVolumeChangesUnsupportedError';
  }
}

export type JobCloudVolumesOptions = {
  /** Changes running containers; without it, live mounts and unmounts are refused. */
  binds?: ContainerVolumeBinds;
  maxVolumes?: number;
  reportNodeError?: RcloneNodeErrorReporter;
};

/** Where a live mount request wants a volume, and what it holds after the mount. */
export type LiveMountResult = { volume: MountedVolumeView; alreadyMounted: boolean };

type Mounts = Pick<RcloneMountManager, 'list' | 'find' | 'volumeNames' | 'mount' | 'setAttachments' | 'unmount'>;
type MountRequest = Parameters<Mounts['mount']>[1];

/**
 * The cloud volumes of one job, one per name, and where each operation sees
 * them. A volume reaches an operation's container in one of two ways: bound
 * when the container is created, from the operation's job definition, or
 * mounted live into the running container, which only that container keeps.
 * Either can be unmounted live, after which containers created later go
 * without the volume until it is mounted live again or a new job definition
 * mounts it. Changes to one name run one at a time, so a container never
 * meets a volume being replaced.
 */
export class JobCloudVolumes implements CloudVolumeMounter {
  private readonly lock = new KeyedAsyncLock();
  private readonly removed = new Set<string>();
  private readonly reserved = new Map<string, readonly OpVolumeTarget[]>();

  constructor(
    private readonly mounts: Mounts,
    private readonly options: JobCloudVolumesOptions = {},
  ) {}

  /**
   * Readies the volumes for the job definition about to run, which declares
   * the cloud volumes `declared`. It may mount again those unmounted live
   * under the one before it: the owner's latest word wins. A volume it does
   * not declare, left on no operation once the earlier definition's stopped,
   * is taken down, so it holds neither a sidecar nor a place under the cap.
   */
  public async followNewDefinition(declared: ReadonlySet<string>): Promise<void> {
    this.removed.clear();
    for (const { volumeName } of await this.mounts.list()) {
      if (declared.has(volumeName)) continue;
      await this.lock
        .run(volumeName, async () => {
          const mount = await this.mounts.find(volumeName);
          if (mount?.attachments.length === 0) await this.takeDown(mount);
        })
        .catch((error: unknown) =>
          this.reportFailure(`Could not take down cloud volume "${volumeName}", which the job definition dropped`, error),
        );
    }
  }

  public async detachOp(opId: string): Promise<void> {
    for (const mount of await this.mounts.list()) {
      if (!mount.attachments.some((attachment) => attachment.opId === opId)) continue;
      await this.lock.run(mount.volumeName, async () => {
        const current = await this.mounts.find(mount.volumeName);
        if (current) await this.mounts.setAttachments(current.volumeName, withoutOp(current.attachments, opId));
      });
    }
  }

  /**
   * The definition wins over what is running: a volume serving the name with
   * another configuration is taken down first, out of every running container.
   */
  public ensureMount(
    spec: S3RcloneSpec,
    target: OpVolumeTarget,
    controller?: AbortController,
  ): Promise<string | undefined> {
    return this.lock.run(spec.volumeName, async () => {
      if (this.removed.has(spec.volumeName)) return undefined;
      this.reserve(spec.volumeName, [target], await this.mounts.list());
      try {
        let existing = await this.mounts.find(spec.volumeName);
        if (existing && existing.mountId !== rcloneMountId(spec)) {
          await this.takeDown(existing);
          existing = undefined;
        }
        const attachments = withAttachment(existing?.attachments ?? [], { ...target, kind: 'definition' });
        const mount = await this.mountHealing(spec, { requester: 'definition', attachments, controller });
        return mount.hostDataDir;
      } finally {
        this.reserved.delete(spec.volumeName);
      }
    });
  }

  public async adoptMounts(opId: string, volumes: readonly DefinitionCloudVolume[]): Promise<void> {
    for (const { spec, target, readonly } of volumes) {
      await this.lock.run(spec.volumeName, async () => {
        const mount = await this.mounts.find(spec.volumeName);
        if (!mount || mount.mountId !== rcloneMountId(spec)) return;
        const attachment: VolumeAttachment = { opId, target, readonly, kind: 'definition' };
        await this.mounts.setAttachments(spec.volumeName, withAttachment(mount.attachments, attachment));
      });
    }
  }

  /**
   * Mounts `spec` into the running containers of the operations `targets`
   * name, each of which must have one. Asking again for what is already
   * there, however it got there, changes nothing but reconnecting a volume
   * whose sidecar died.
   */
  public async mountLive(
    spec: S3RcloneSpec,
    targets: readonly OpVolumeTarget[],
  ): Promise<LiveMountResult> {
    const binds = this.requireBinds();
    const name = spec.volumeName;
    return this.lock.run(name, async () => {
      const existing = await this.mounts.find(name);
      if (existing) {
        this.assertSame(existing, spec, targets);
        const mount = await this.mountHealing(spec, { requester: 'live', attachments: existing.attachments });
        return { volume: toMountedVolumeView(mount), alreadyMounted: true };
      }
      const [idle] = await binds.opsWithoutRunningContainer(targets.map(({ opId }) => opId));
      if (idle) throw new RcloneVolumeConflictError(name, `Operation "${idle}" has no running container to mount into`);
      this.reserve(name, targets, await this.mounts.list());
      try {
        const attachments = targets.map((target): VolumeAttachment => ({ ...target, kind: 'live' }));
        const mount = await this.mounts.mount(spec, { requester: 'live', attachments });
        await this.bindOrTakeDown(binds, mount);
        this.removed.delete(name);
        return { volume: toMountedVolumeView(mount), alreadyMounted: false };
      } finally {
        this.reserved.delete(name);
      }
    });
  }

  /** Unmounts a volume, wherever it came from, from every running container, then stops it. */
  public async unmountLive(volumeName: string): Promise<UnmountVolumeResult> {
    this.requireBinds();
    return this.lock.run(volumeName, async () => {
      const mount = await this.mounts.find(volumeName);
      if (!mount) throw new RcloneVolumeNotFoundError(volumeName);
      const result = await this.takeDown(mount);
      this.removed.add(volumeName);
      return result;
    });
  }

  public async list(): Promise<MountedVolumeView[]> {
    return (await this.mounts.list()).map(toMountedVolumeView);
  }

  /**
   * Mounts again the live volumes of a container that has just (re)started.
   * A volume that fails is reported to the node, so it does not keep the
   * others from binding; failing to list the volumes rejects.
   */
  public async rebindContainer(containerId: string): Promise<void> {
    const { binds } = this.options;
    if (!binds) return;
    for (const { volumeName } of await this.mounts.list()) {
      await this.lock
        .run(volumeName, async () => {
          const mount = await this.mounts.find(volumeName);
          if (mount) await binds.rebindContainer(containerId, [{ ...mount, name: volumeName }]);
        })
        .catch((error: unknown) =>
          this.reportFailure(`Could not bind cloud volume "${volumeName}" again after a restart`, error),
        );
    }
  }

  /**
   * Mounts `spec` as `request` asks. When that replaced a dead sidecar, every
   * running container that had the volume, from its definition or live, holds
   * a copy of the dead mount, which the new one does not reach: each is
   * removed and the volume bound again in its place.
   */
  private async mountHealing(spec: S3RcloneSpec, request: MountRequest): Promise<ActiveRcloneMount> {
    const before = await this.mounts.find(spec.volumeName);
    const mount = await this.mounts.mount(spec, request);
    const { binds } = this.options;
    if (binds && before && before.mountedAt !== mount.mountedAt) {
      await binds.unbind(mount.volumeName, before.attachments);
      await binds.bind(mount.volumeName, mount.attachments);
    }
    return mount;
  }

  private requireBinds(): ContainerVolumeBinds {
    if (!this.options.binds) throw new LiveVolumeChangesUnsupportedError();
    return this.options.binds;
  }

  private assertSame(mount: ActiveRcloneMount, spec: S3RcloneSpec, targets: readonly OpVolumeTarget[]): void {
    if (mount.mountId !== rcloneMountId(spec) || !haveSameTargets(mount.attachments, targets)) {
      throw new RcloneVolumeConflictError(spec.volumeName);
    }
  }

  /**
   * Holds a place for `name` under the cap, checking its targets against
   * those of every other volume, mounted or reserved. Synchronous, so
   * concurrent mounts of other names see each other's places.
   */
  private reserve(
    name: string,
    targets: readonly OpVolumeTarget[],
    mounted: readonly ActiveRcloneMount[],
  ): void {
    const names = new Set([...this.mounts.volumeNames(), ...this.reserved.keys()]);
    const maxVolumes = this.options.maxVolumes ?? MAX_VOLUMES_PER_JOB;
    if (!names.has(name) && names.size >= maxVolumes) throw new CloudVolumeLimitError(maxVolumes);
    const others = [
      ...mounted.filter((mount) => mount.volumeName !== name).flatMap((mount) => mount.attachments),
      ...[...this.reserved].flatMap(([other, reserved]) => (other === name ? [] : reserved)),
    ];
    const overlap = findOverlappingTarget(others, targets);
    if (overlap) {
      throw new RcloneVolumeConflictError(
        name,
        `Operation "${overlap.opId}" already has a volume on, over or under ${overlap.target}`,
      );
    }
    this.reserved.set(name, targets);
  }

  private async bindOrTakeDown(binds: ContainerVolumeBinds, mount: ActiveRcloneMount): Promise<void> {
    try {
      await binds.bind(mount.volumeName, mount.attachments);
    } catch (error) {
      // The volume this request mounted comes down again, so a failed request
      // leaves nothing behind.
      await this.takeDown(mount).catch((rollbackError: unknown) =>
        this.reportFailure(
          `Could not take down cloud volume "${mount.volumeName}" after its bind failed`,
          rollbackError,
        ),
      );
      throw error;
    }
  }

  /** Unbinds before the volume goes, so no container is left on a dead mount. */
  private async takeDown(mount: ActiveRcloneMount): Promise<UnmountVolumeResult> {
    await this.options.binds?.unbind(mount.volumeName, mount.attachments);
    return this.mounts.unmount(mount.volumeName);
  }

  private reportFailure(message: string, error: unknown): void {
    console.warn(`${message}: ${String(error)}`);
    void this.options.reportNodeError?.(
      buildCloudVolumeNodeError({
        errorType: 'cloudVolumeMount',
        errorName: 'VolumeBindError',
        message,
        error,
      }),
    );
  }
}
