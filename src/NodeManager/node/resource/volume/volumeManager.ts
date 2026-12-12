import { RequiredResource } from '@nosana/kit';
import { applyLoggingProxyToClass, createLoggingProxy } from '@nosana/common';
import { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import {
  createResourceName,
  nosanaBucket,
  ProgressBarReporter,
  VolumeCache,
  type ReclaimHandler,
} from '@nosana/job-runtime/resources';

import { NodeRepository } from '../../../repository/NodeRepository.js';
import { hasDockerVolume } from '../helpers/hasDockerVolume.js';
import { hoursSinceDate } from '../helpers/hoursSunceDate.js';
import { configs } from '../../../configs/configs.js';

/**
 * The node's resource volumes: what the market requires, downloaded ahead of
 * any job, and the upkeep of the cache (expiry, prune). What a job does with
 * the cache (see VolumeCache) runs in its sidecar, on a copy of the records;
 * the node holds a VolumeCache of its own on the records themselves, which
 * downloads the market's volumes.
 */
export class VolumeManager {
  private fetched: boolean = false;
  private market_required_volumes: RequiredResource[] = [];
  private cache: VolumeCache;

  constructor(
    private containerOrchestration: ContainerOrchestrationInterface,
    private repository: NodeRepository,
    options: {
      reclaimSocketDir?: string;
      onReclaim?: ReclaimHandler;
    } = {},
  ) {
    applyLoggingProxyToClass(this);

    // Built on the logged orchestration and records, so what the cache does is
    // logged once, the same as what this class does. The reporter's calls are
    // the download progress in the logs.
    this.cache = new VolumeCache(
      this.containerOrchestration,
      this.repository,
      configs().resourceManager.containerImage,
      {
        progressBarReporter: createLoggingProxy(new ProgressBarReporter()),
        reclaimSocketDir: options.reclaimSocketDir,
        onReclaim: options.onReclaim,
      },
    );
  }

  /** Resource keys and Docker volume names of downloads currently in progress. */
  get activeProtectedVolumes(): ReadonlySet<string> {
    return this.cache.activeProtectedVolumes;
  }

  /** The image that downloads resources into volumes. */
  get resourceManagerImage(): string {
    return this.cache.resourceManagerImage;
  }

  /** Keys of the volumes the market requires, which every project may reuse. */
  get marketVolumeKeys(): string[] {
    return this.cache.marketVolumeKeys;
  }

  public async pullMarketRequiredVolumes(
    remoteResources: RequiredResource[],
  ): Promise<void> {
    this.fetched = true;
    this.market_required_volumes = remoteResources;
    this.cache.setMarketVolumes(remoteResources.map(createResourceName));

    const hasResourceManagerImage = await this.containerOrchestration.hasImage(
      this.resourceManagerImage,
    );

    if (!hasResourceManagerImage) {
      await this.containerOrchestration.pullImage(this.resourceManagerImage);
    }

    const controller = new AbortController();

    const savedVolumes = this.repository.getVolumesResources();
    for (const resource of this.market_required_volumes) {
      // A pending entry is a download that never finished — the volume exists
      // but its contents can't be trusted, so it must be synced, not skipped.
      const saved = savedVolumes[createResourceName(resource)];
      if (!saved || saved.pending) {
        await this.cache.createRemoteVolume(resource, controller);
      }
    }
  }

  public async pruneVolumes(): Promise<void> {
    const cachedVolumes = await this.containerOrchestration.listVolumes();
    const dbVolume = Object.entries(this.repository.getVolumesResources());

    for (const { Name } of cachedVolumes) {
      const dbEntry = dbVolume.find((vol) => vol[1].volume === Name);

      if (dbEntry && dbEntry[1].required) continue;

      await this.containerOrchestration.deleteVolume(Name);

      if (dbEntry) {
        this.repository.deleteVolumeResource(dbEntry[0]);
      }
    }
  }

  public async resyncResourcesDB(): Promise<void> {
    const savedVolumes = await this.containerOrchestration.listVolumes();

    for (const [resource, value] of Object.entries(
      this.repository.getVolumesResources(),
    )) {
      // RENAME NOSANA S3 BUCKETS TO CLOUDFRONT
      if (resource.includes('s3://nos-ai-models-qllsn32u')) {
        this.repository.updateVolumeResource(
          `${resource.replace('s3://nos-ai-models-qllsn32u', nosanaBucket)}`,
          value,
        );
        this.repository.deleteVolumeResource(resource);
      }
    }

    const marketVolumes = this.marketVolumeKeys;
    for (const [resource, { volume, lastUsed, required }] of Object.entries(
      this.repository.getVolumesResources(),
    )) {
      if (!hasDockerVolume(volume, savedVolumes)) {
        this.repository.deleteVolumeResource(resource);
        continue;
      }

      if ((!this.fetched && required) || marketVolumes.includes(resource)) {
        continue;
      }

      const hoursSinceLastUsed = hoursSinceDate(new Date(lastUsed));

      if (hoursSinceLastUsed > 24) {
        try {
          await this.containerOrchestration.deleteVolume(volume);
          // Keyed by resource name — `volume` is the Docker volume ID, which
          // this map is not keyed by, so passing it left the entry behind
          // pointing at a deleted volume.
          this.repository.deleteVolumeResource(resource);
        } catch (err) {
          // The entry is kept so the next resync retries. A leftover container
          // holding the volume is the usual cause, which the container resync
          // that runs first now clears; log rather than swallow so a removal
          // that still fails is visible instead of silently leaking disk.
          console.error(
            `Failed to remove expired volume ${volume}: ${
              (err as Error).message
            }`,
          );
        }
      }
    }
  }
}
