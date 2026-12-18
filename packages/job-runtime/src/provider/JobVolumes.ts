import type { JobDefinition, Volume } from '@nosana/kit';
import { OperationError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { CloudVolumeMounter, DefinitionCloudVolume, VolumeMount } from './ports.js';
import type { RcloneNodeErrorReporter } from './rclone/rcloneConfig.js';
import { buildCloudVolumeNodeError } from './rclone/rcloneUserErrors.js';
import {
  getCloudVolumeSpec,
  isDeclaredS3Volume,
  type ParseS3VolumeOptions,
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
 * come from the job's cloud volumes (an rclone FUSE sidecar each). Deduplicates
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
    private readonly cloudVolumes?: CloudVolumeMounter,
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

  /**
   * The mounts of `opId`'s new container: its `op.args.volumes`, less any
   * cloud volume unmounted from the job since. Where the op's earlier
   * containers had volumes no longer counts.
   */
  public async resolveMounts(
    jobId: string,
    volumes: Volume[] | undefined,
    controller: AbortController | undefined,
    definition: JobDefinition | undefined,
    options: { opId: string },
  ): Promise<VolumeMount[]> {
    await this.cloudVolumes?.detachOp(options.opId);
    const mounts: VolumeMount[] = [];
    for (const volume of volumes ?? []) {
      const mount = await this.resolveMount(jobId, options.opId, volume, { controller, definition });
      if (mount) mounts.push(mount);
    }
    return mounts;
  }

  /** Forgets where `opId`'s containers had cloud volumes, once they are gone. */
  public async detachOp(opId: string): Promise<void> {
    await this.cloudVolumes?.detachOp(opId);
  }

  /** Takes up the cloud volumes of `opId` when a restarted sidecar resumes its container. */
  public async adoptMounts(
    opId: string,
    volumes?: Volume[],
    definition?: JobDefinition,
  ): Promise<void> {
    if (!volumes?.length || !this.cloudVolumes) return;
    const cloud: DefinitionCloudVolume[] = [];
    for (const volume of volumes) {
      const spec = getCloudVolumeSpec(definition, volume.name, this.s3Options);
      if (spec) cloud.push({ spec, target: volume.dest, readonly: volume.readonly ?? false });
    }
    if (cloud.length > 0) await this.cloudVolumes.adoptMounts(opId, cloud);
  }

  private async resolveMount(
    jobId: string,
    opId: string,
    volume: Volume,
    { controller, definition }: { controller?: AbortController; definition?: JobDefinition },
  ): Promise<VolumeMount | undefined> {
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
      if (!this.cloudVolumes) {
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
      const hostPath = await this.cloudVolumes.ensureMount(
        cloudSpec,
        { opId, target: volume.dest, readonly },
        controller,
      );
      if (!hostPath) {
        console.info(`Cloud volume "${volume.name}" was unmounted from this job; operation "${opId}" starts without it`);
        return undefined;
      }
      // Private, as binds are by default: a container that restarts while the
      // volume is down binds the bare directory, and must not then receive a
      // mount of the name made later for other operations.
      return { type: 'bind', name: hostPath, dest: volume.dest, readonly };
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
