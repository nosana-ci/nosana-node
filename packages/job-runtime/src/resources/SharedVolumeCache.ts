import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { ResourceRecords } from './records.js';

const SHARED_VOLUME_KEY_PREFIX = 'volume';

/**
 * Cache key for a job-defined shared volume (`op.args.volumes`).
 *
 * Scoped to `project` when present so one project's writable volume can never
 * be read or poisoned by another project. The `volume::` prefix isolates
 * shared volume keys from S3/HF/Ollama remote resource keys.
 */
export function createSharedVolumeKey(name: string, project?: string): string {
  return project
    ? `${SHARED_VOLUME_KEY_PREFIX}::${name}::${project}`
    : `${SHARED_VOLUME_KEY_PREFIX}::${name}`;
}

/**
 * Manages job-defined shared volumes (`op.args.volumes`) in the node's 24h
 * volume cache. Deduplicates concurrent creation for the same `(name, project)`
 * and self-heals stale cache entries whose underlying Docker/Podman volume was
 * removed externally.
 */
export class SharedVolumeCache {
  private readonly pending = new Map<string, Promise<string>>();

  constructor(
    private readonly orchestration: Pick<
      ContainerOrchestrationInterface,
      'createVolume' | 'hasVolume'
    >,
    private readonly repository: Pick<
      ResourceRecords,
      'getVolumeResource' | 'updateVolumeResource' | 'deleteVolumeResource'
    >,
  ) {}

  public getOrCreate(
    name: string,
    project?: string,
    controller?: AbortController,
  ): Promise<string> {
    const key = createSharedVolumeKey(name, project);
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const promise = this.ensureVolume(key, project, controller).finally(() => {
      this.pending.delete(key);
    });
    this.pending.set(key, promise);
    return promise;
  }

  private async ensureVolume(
    key: string,
    project?: string,
    controller?: AbortController,
  ): Promise<string> {
    const existing = this.repository.getVolumeResource(key);

    if (existing?.volume) {
      if (await this.orchestration.hasVolume(existing.volume)) {
        this.repository.updateVolumeResource(key, {
          volume: existing.volume,
          required: false,
          lastUsed: new Date(),
          usage: (existing.usage ?? 0) + 1,
          pending: false,
          project,
        });
        return existing.volume;
      }

      this.repository.deleteVolumeResource(key);
    }

    const response = await this.orchestration.createVolume(undefined, controller);
    // Podman returns `name`, Docker returns `Name`.
    const volumeName = (response as { name?: string }).name ?? response.Name;

    if (!volumeName) {
      throw new Error(`Container runtime returned no volume name for ${key}`);
    }

    this.repository.updateVolumeResource(key, {
      volume: volumeName,
      required: false,
      lastUsed: new Date(),
      usage: 1,
      pending: false,
      project,
    });

    return volumeName;
  }
}
