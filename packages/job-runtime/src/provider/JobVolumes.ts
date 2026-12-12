import type { JobDefinition, Volume } from '@nosana/kit';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { CloudVolumeMounter, VolumeMount } from './ports.js';
import { getCloudVolumeSpec } from './rclone/rcloneVolumeSpec.js';

/** PoC-safe volume reference accepting `readonly` before `@nosana/kit` publishes it. */
export type JobVolumeRef = Volume & { readonly?: boolean };

/** Docker/Podman volume name for a job-scoped shared volume. */
export function jobVolumeName(jobId: string, name: string): string {
  return `${jobId}-${name}`;
}

/**
 * Manages job-scoped shared volumes for both `op.args.volumes` and legacy
 * `container/create-volume` operations. Local volumes are backed by a job-scoped
 * Docker/Podman volume; volumes declared in top-level `definition.volumes` are
 * mounted live via the cloud mount driver (rclone FUSE sidecar). Deduplicates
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
    volumes?: JobVolumeRef[],
    controller?: AbortController,
    definition?: JobDefinition,
  ): Promise<VolumeMount[]> {
    if (!volumes?.length) return [];
    const mounts: VolumeMount[] = [];
    for (const volume of volumes) {
      mounts.push(await this.resolveMount(jobId, volume, controller, definition));
    }
    return mounts;
  }

  private async resolveMount(
    jobId: string,
    volume: JobVolumeRef,
    controller?: AbortController,
    definition?: JobDefinition,
  ): Promise<VolumeMount> {
    const readonly = volume.readonly ?? false;
    const cloudSpec = getCloudVolumeSpec(definition, volume.name);
    if (cloudSpec) {
      if (!this.rcloneMounts) {
        throw new Error(`Cloud volume "${volume.name}" requested without an rclone mount manager`);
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
