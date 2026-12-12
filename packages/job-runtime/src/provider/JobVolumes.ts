import type { Volume } from '@nosana/kit';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { VolumeMount } from './ports.js';

/** Docker/Podman volume name for a job-scoped shared volume. */
export function jobVolumeName(jobId: string, name: string): string {
  return `${jobId}-${name}`;
}

/**
 * Manages job-scoped shared volumes for both `op.args.volumes` and legacy
 * `container/create-volume` operations. Deduplicates concurrent creation for
 * the same `(jobId, name)` so parallel operations mount one volume without
 * racing.
 */
export class JobVolumes {
  private readonly pending = new Map<string, Promise<string>>();

  constructor(
    private readonly orchestration: Pick<
      ContainerOrchestrationInterface,
      'createVolume' | 'hasVolume'
    >,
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
  ): Promise<VolumeMount[]> {
    if (!volumes?.length) return [];
    const mounts: VolumeMount[] = [];
    for (const volume of volumes) {
      const name = await this.ensure(jobId, volume.name, controller);
      mounts.push({
        dest: volume.dest,
        name,
        readonly: volume.readonly ?? false,
      });
    }
    return mounts;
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
