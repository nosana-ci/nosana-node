import { HFResource, Market, RequiredResource } from '@nosana/kit';
import { JOB_RUNTIME_CONTAINER_PREFIX } from '@nosana/job-runtime/host';
import {
  DiskSpaceReclaimer,
  HOURLY_RECLAIM_INTERVAL_MS,
  type FreeBytesProbe,
  type ReclaimOptions,
  type ReclaimResult,
  type ResourceCacheChanges,
  type ResourceCacheSnapshot,
} from '@nosana/job-runtime/resources';

import { configs } from '../../configs/configs.js';
import { HostManager } from '../market/hostManager.js';
import { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import { NodeRepository } from '../../repository/NodeRepository.js';
import { ImageManager, RequiredImage } from './image/imageManager.js';
import { VolumeManager } from './volume/volumeManager.js';

export interface ResourceManagerOptions {
  /** Directory for `resource-manager` unix sockets during market downloads. */
  reclaimSocketDir?: string;
  /** Injectable free-space probe for deterministic testing. */
  getFreeBytes?: FreeBytesProbe;
}

/**
 * The market endpoint reports an HF resource's model as `url`, the field it
 * also uses for S3, while everywhere else in the node — job definitions
 * included — an HF resource names it `repo`. Translate on the way in, so only
 * one shape reaches the download path.
 *
 * Resources that already carry `repo` are left alone: this is the market
 * boundary, but the same manager serves job resources.
 */
export function normalizeMarketResources(
  resources: RequiredResource[],
): RequiredResource[] {
  return resources.map((resource) => {
    if (resource.type !== 'HF') return resource;

    const hf = resource as HFResource & { url?: string };
    if (hf.repo || !hf.url) return resource;

    return { ...hf, repo: hf.url };
  });
}

/**
 * A required image as the market endpoint reports it. It reported bare image
 * names before it could carry registry credentials, and the node and the host
 * manager release independently, so a node has to read both shapes: the string
 * form outlives the field it was replaced by.
 */
export type MarketRequiredImage =
  | string
  | {
      name: string;
      server?: string;
      username?: string;
      password?: string;
    };

/**
 * Translates market required images into the shape the pull path reads.
 *
 * Credentials ride along only when the market names an account to pull as. A
 * `server` on its own names a registry without authenticating to it, and the
 * node still pulls from it anonymously, so it is not enough on its own to make
 * the image a private one.
 */
export function normalizeMarketImages(
  required_images: MarketRequiredImage[],
): RequiredImage[] {
  return required_images.map((image) => {
    if (typeof image === 'string') return { name: image };

    const { name, server, username, password } = image;

    if (!username && !password) return { name };

    return { name, auth: { server, username, password } };
  });
}

export class ResourceManager {
  private required_market: string | undefined;
  private marketMinDiskSpaceGb: number | undefined;
  private readonly reclaimer: DiskSpaceReclaimer;
  private sweepTimer: NodeJS.Timeout | undefined;
  private sweepInFlight = false;

  public images: ImageManager;
  public volumes: VolumeManager;

  constructor(
    private containerOrchestration: ContainerOrchestrationInterface,
    private repository: NodeRepository,
    options: ResourceManagerOptions = {},
  ) {
    this.images = new ImageManager(containerOrchestration, repository);
    this.volumes = new VolumeManager(containerOrchestration, repository, {
      reclaimSocketDir: options.reclaimSocketDir,
      onReclaim: (neededBytes) =>
        this.reclaimDiskSpace(this.minDiskSpaceGb, false, { neededBytes }),
    });
    this.reclaimer = new DiskSpaceReclaimer({
      orchestration: containerOrchestration,
      records: repository,
      getMarketImages: () => this.images.marketImages,
      getMarketVolumes: () => this.volumes.marketVolumeKeys,
      protectedImages: () => this.infraProtectedImages(),
      protectedVolumes: () => this.volumes.activeProtectedVolumes,
      getFreeBytes: options.getFreeBytes,
    });
  }

  /** Active market's target free disk space in GiB, falling back to `.env` `MIN_DISK_SPACE`. */
  get minDiskSpaceGb(): number {
    return this.marketMinDiskSpaceGb ?? configs().minDiskSpace;
  }

  /** Delegates disk-space reclamation to the centralized LRU reclaimer. */
  public reclaimDiskSpace(
    targetFreeGb: number,
    pruneRequired: boolean,
    options?: ReclaimOptions,
  ): Promise<ReclaimResult> {
    return this.reclaimer.reclaim(targetFreeGb, pruneRequired, options);
  }

  /**
   * Starts an `.unref()`ed periodic sweep while the node is idle/queued,
   * expiring 24h-old resources and reclaiming disk space below `minDiskSpaceGb`.
   */
  public startPeriodicSweep(
    shouldRun: () => boolean,
    intervalMs: number = HOURLY_RECLAIM_INTERVAL_MS,
  ): void {
    this.stopPeriodicSweep();
    this.sweepTimer = setInterval(() => {
      void this.runPeriodicSweep(shouldRun);
    }, intervalMs);
    this.sweepTimer.unref();
  }

  /** Stops any active periodic idle reclamation sweep. */
  public stopPeriodicSweep(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /** Runs `task` while the periodic idle sweep is active, stopping it when `task` settles. */
  public async withPeriodicSweep<T>(
    shouldRun: () => boolean,
    task: () => Promise<T>,
  ): Promise<T> {
    this.startPeriodicSweep(shouldRun);
    try {
      return await task();
    } finally {
      this.stopPeriodicSweep();
    }
  }

  /**
   * @param liveJob A job this node still runs, whose runtime outlived the
   *   node's last process: its sidecar is left running for the node to
   *   reattach to. The cache is then left as it is: the sidecar pulls and
   *   downloads on its own copy of the records meanwhile, so nothing is
   *   expired under it, and the market's resources are not fetched beside it.
   *   Its changes come back with the job, and the next resync catches up.
   */
  public async resyncResourcesDB(liveJob?: string): Promise<void> {
    await this.resyncContainersDB(liveJob);
    if (liveJob) return;

    await this.images.resyncImagesDB();
    await this.volumes.resyncResourcesDB();
    await this.reclaimDiskSpace(this.minDiskSpaceGb, false);

    if (this.required_market) {
      await this.fetchMarketRequiredResources(this.required_market);
    }
  }

  /**
   * Tears down containers this node started that are still around at resync.
   *
   * A resync runs between jobs with nothing of ours meant to be running, so any
   * tracked container is one a crash or restart orphaned — a dead resource
   * download still holding its volume, or a job container never cleaned up.
   * Each is stopped, removed and untracked. The record is only ever written for
   * job-scoped containers, so the persistent API proxy is left untouched, and
   * because entries are keyed by containers this node created, a co-tenant
   * node's containers and a user's own are never in scope.
   *
   * The one exception is `liveJob`, a job still running in its runtime while
   * the node restarted: its sidecar is left for the node to reattach to. What
   * the sidecar starts is not recorded here; it carries the job's label (see
   * ContainerJobRuntime.sweep).
   */
  public async resyncContainersDB(liveJob?: string): Promise<void> {
    const sidecar = liveJob && JOB_RUNTIME_CONTAINER_PREFIX + liveJob;
    for (const [id, { name }] of Object.entries(
      this.repository.getContainersResources(),
    )) {
      if (sidecar && name === sidecar) continue;
      try {
        if (await this.containerOrchestration.doesContainerExist(id)) {
          await this.containerOrchestration.stopAndDeleteContainer(id);
        }
      } catch (err) {
        // A container that will not go stays tracked for the next resync rather
        // than being forgotten; the volume it holds is reclaimed once it does.
        console.error(
          `Failed to clean up leftover container ${name ?? id}: ${
            (err as Error).message
          }`,
        );
        continue;
      }
      this.repository.untrackContainer(id);
    }
  }

  public async fetchMarketRequiredResources(market: Market | string): Promise<void> {
    this.required_market = typeof market === 'string' ? market : market.address.toString();

    const data = await HostManager.getMarketRequiredResources(this.required_market);

    if (!data) {
      return;
    }

    this.marketMinDiskSpaceGb =
      typeof data.min_disk_space_gb === 'number' &&
      Number.isFinite(data.min_disk_space_gb) &&
      data.min_disk_space_gb >= 0
        ? data.min_disk_space_gb
        : undefined;

    await this.images.pullMarketRequiredImages(
      normalizeMarketImages(data.required_images),
    );
    await this.volumes.pullMarketRequiredVolumes(
      normalizeMarketResources(data.required_remote_resources),
    );
  }

  /** The records a job's sidecar starts from (see FileResourceRecords). */
  public jobCacheSnapshot(): ResourceCacheSnapshot {
    return {
      images: this.repository.getImagesResources(),
      volumes: this.repository.getVolumesResources(),
      marketImages: [...this.images.marketImages],
      marketVolumes: this.volumes.marketVolumeKeys,
      minDiskSpaceGb: this.minDiskSpaceGb,
      protectedImages: this.infraProtectedImages(),
    };
  }

  /**
   * Writes back what a job changed in its copy of the records, however it
   * ended. Whatever it used is stamped as used now, at its end: a resource a
   * long job holds is not expired the moment the job is over.
   */
  public applyJobCacheChanges(changes: ResourceCacheChanges): void {
    const lastUsed = new Date();
    for (const [image, record] of Object.entries(changes.images ?? {})) {
      if (record) this.repository.updateImageResource(image, { ...record, lastUsed });
      else this.repository.deleteImageResource(image);
    }
    for (const [key, record] of Object.entries(changes.volumes ?? {})) {
      if (record) this.repository.updateVolumeResource(key, { ...record, lastUsed });
      else this.repository.deleteVolumeResource(key);
    }
  }

  public async prune(): Promise<void> {
    await this.images.pruneImages();
    await this.volumes.pruneVolumes();
  }

  private infraProtectedImages(): string[] {
    const { jobRuntime, frp, resourceManager, rclone } = configs();
    return [
      jobRuntime.containerImage,
      frp.containerImage,
      resourceManager.containerImage,
      rclone.containerImage,
    ].filter(Boolean);
  }

  private async runPeriodicSweep(shouldRun: () => boolean): Promise<void> {
    if (this.sweepInFlight || !shouldRun()) return;
    this.sweepInFlight = true;
    try {
      await this.images.resyncImagesDB();
      await this.volumes.resyncResourcesDB();
      await this.reclaimDiskSpace(this.minDiskSpaceGb, false);
    } catch (error) {
      console.error(
        `Periodic disk reclamation sweep failed: ${
          (error as Error).message ?? String(error)
        }`,
      );
    } finally {
      this.sweepInFlight = false;
    }
  }
}
