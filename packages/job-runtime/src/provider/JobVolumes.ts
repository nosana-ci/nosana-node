import type { JobDefinition, Volume } from '@nosana/kit';
import { OperationError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { CloudVolumeMounter, VolumeMount } from './ports.js';
import {
  CONTAINER_VOLUMES_ROOT,
  type RcloneNodeErrorReporter,
} from './rclone/rcloneConfig.js';
import { buildCloudVolumeNodeError } from './rclone/rcloneUserErrors.js';
import {
  getCloudVolumeSpec,
  isDeclaredS3Volume,
  type ParseS3VolumeOptions,
  type S3RcloneSpec,
} from './rclone/rcloneVolumeSpec.js';

export type JobVolumesOptions = ParseS3VolumeOptions & {
  reportNodeError?: RcloneNodeErrorReporter;
};

/** Docker/Podman volume name for a job-scoped shared volume. */
export function jobVolumeName(jobId: string, name: string): string {
  return `${jobId}-${name}`;
}

/**
 * Manages job-scoped shared volumes for both `op.args.volumes` and legacy
 * `container/create-volume` operations. Local volumes are backed by a job-scoped
 * Docker/Podman volume; volumes declared as S3 in top-level `definition.volumes`
 * are mounted live via the cloud mount driver (rclone FUSE sidecar). Deduplicates
 * concurrent creation for the same `(jobId, name)` so parallel operations mount
 * one volume without racing.
 */
export class JobVolumes {
  private readonly pending = new Map<string, Promise<string>>();

  constructor(
    private readonly orchestration: Pick<
      ContainerOrchestrationInterface,
      'createVolume' | 'hasVolume'
    >,
    private readonly rcloneMounts?: CloudVolumeMounter,
    private readonly s3Options: JobVolumesOptions = {},
  ) {}

  public ensure(
    jobId: string,
    name: string,
    controller?: AbortController,
  ): Promise<string> {
    const volumeName = jobVolumeName(jobId, name);
    const inFlight = this.pending.get(volumeName);
    if (inFlight) return inFlight;

    const promise = this.createIfMissing(volumeName, controller).finally(() => {
      this.pending.delete(volumeName);
    });
    this.pending.set(volumeName, promise);
    return promise;
  }

  public async resolveMounts(
    jobId: string,
    volumes?: Volume[],
    controller?: AbortController,
    definition?: JobDefinition,
    options?: { opId?: string; teeRuntime?: string },
  ): Promise<VolumeMount[]> {
    const mounts: VolumeMount[] = [];
    for (const volume of volumes ?? []) {
      mounts.push(await this.resolveMount(jobId, volume, controller, definition));
    }
    const staging = await this.resolveStagingMount(mounts, options);
    if (staging) mounts.push(staging);
    return mounts;
  }

  /**
   * Returns the always-on `ro,rslave` per-op staging mount (`/mnt/nosana/volumes`)
   * so cloud volumes mounted later via the Job API propagate live into selected
   * containers. Returns `undefined` when staging is unsupported on this host/TEE,
   * or when an explicit op volume targets `/mnt/nosana/volumes` or a subpath beneath it.
   */
  public async resolveStagingMount(
    existingMounts: readonly VolumeMount[] = [],
    options: { opId?: string; teeRuntime?: string } = {},
  ): Promise<VolumeMount | undefined> {
    if (!this.rcloneMounts?.ensureStagingRoot) return undefined;
    const conflicting = existingMounts.find((mount) => isStagingPathConflict(mount.dest));
    if (conflicting) {
      console.warn(
        `Skipping default dynamic volumes mount at ${CONTAINER_VOLUMES_ROOT}: operation explicitly mounts "${conflicting.dest}"`,
      );
      return undefined;
    }
    const hostStagingRoot = await this.rcloneMounts.ensureStagingRoot(
      options.opId,
      options.teeRuntime,
    );
    if (!hostStagingRoot) return undefined;
    return {
      type: 'bind',
      name: hostStagingRoot,
      dest: CONTAINER_VOLUMES_ROOT,
      readonly: true,
      propagation: 'rslave',
    };
  }

  /** Re-adopts already-running S3 sidecars when a restarted sidecar resumes a container. */
  public async adoptMounts(
    volumes?: Volume[],
    definition?: JobDefinition,
  ): Promise<void> {
    if (!volumes?.length || !this.rcloneMounts?.adoptMounts) return;
    const specs: S3RcloneSpec[] = [];
    for (const volume of volumes) {
      const spec = getCloudVolumeSpec(definition, volume.name, this.s3Options);
      if (spec) specs.push(spec);
    }
    if (specs.length > 0) {
      await this.rcloneMounts.adoptMounts(specs);
    }
  }

  private async resolveMount(
    jobId: string,
    volume: Volume,
    controller?: AbortController,
    definition?: JobDefinition,
  ): Promise<VolumeMount> {
    const readonly = volume.readonly ?? false;
    if (isDeclaredS3Volume(definition, volume.name)) {
      const cloudSpec = getCloudVolumeSpec(definition, volume.name, this.s3Options);
      if (!cloudSpec) {
        void this.s3Options.reportNodeError?.(
          buildCloudVolumeNodeError({
            errorType: 'cloudVolumeConfig',
            errorName: 'InvalidCloudVolumeConfig',
            message: `Cloud volume "${volume.name}" rejected by S3 config/endpoint validation (allowPrivateEndpoints=${this.s3Options.allowPrivateEndpoints === true})`,
          }),
        );
        throw OperationError.wrap(
          new Error(
            `Cloud volume "${volume.name}" has an invalid or disallowed S3 configuration`,
          ),
          'resource-error',
        );
      }
      if (!this.rcloneMounts) {
        void this.s3Options.reportNodeError?.(
          buildCloudVolumeNodeError({
            errorType: 'cloudVolumeConfig',
            errorName: 'MissingCloudVolumeDriver',
            message: `Cloud volume "${volume.name}" requested without an rclone mount manager`,
          }),
        );
        throw OperationError.wrap(
          new Error(`Cloud volume "${volume.name}" is not supported on this node`),
          'resource-error',
        );
      }
      const hostPath = await this.rcloneMounts.ensureMount(cloudSpec, controller);
      return {
        type: 'bind',
        name: hostPath,
        dest: volume.dest,
        readonly,
        propagation: 'rslave',
      };
    }

    const name = await this.ensure(jobId, volume.name, controller);
    return { dest: volume.dest, name, readonly };
  }

  private async createIfMissing(
    volumeName: string,
    controller?: AbortController,
  ): Promise<string> {
    if (!(await this.orchestration.hasVolume(volumeName))) {
      await this.orchestration.createVolume(volumeName, controller);
    }
    return volumeName;
  }
}

function isStagingPathConflict(dest: string): boolean {
  const normalized = dest.replace(/\/+$/, '');
  return (
    normalized === CONTAINER_VOLUMES_ROOT ||
    normalized.startsWith(`${CONTAINER_VOLUMES_ROOT}/`)
  );
}
