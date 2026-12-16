import path from 'path';
import type { JobDefinition } from '@nosana/kit';
import { createLoggingProxy, describeError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { JOB_RUNTIME_FILES } from '../host/contract.js';
import type { JobResources } from '../provider/ports.js';
import type { RcloneSpaceReclaimer } from '../provider/rclone/rcloneConfig.js';
import type { FlowStore } from '../store/FlowStore.js';
import { FileResourceRecords } from './FileResourceRecords.js';
import { ImageCache } from './ImageCache.js';
import { createJobResources } from './jobResources.js';
import { ProgressBarReporter } from './progressBarReporter.js';
import { collectProtectedJobResources } from './reclaim/protectedJobResources.js';
import {
  DiskSpaceReclaimer,
  HOURLY_RECLAIM_INTERVAL_MS,
} from './reclaim/DiskSpaceReclaimer.js';
import type { ResourceCacheSnapshot } from './records.js';
import { VolumeCache } from './VolumeCache.js';

export interface CreateJobRuntimeResourcesOptions {
  orchestration: ContainerOrchestrationInterface;
  snapshot: ResourceCacheSnapshot;
  hostDir: string;
  frpImage: string;
  resourceManagerImage: string;
  rcloneImage?: string;
  store: Pick<FlowStore, 'updateOpStateError'>;
  getActiveDefinition: () => JobDefinition | undefined;
  getProject: () => string | undefined;
}

/**
 * Builds the job sidecar's resource cache, centralized LRU disk reclaimer,
 * `resource-manager` unix-socket reclaim hook, and `.unref()`ed hourly sweep
 * timer in one place.
 */
export function createJobRuntimeResources(
  options: CreateJobRuntimeResourcesOptions,
): {
  resources: JobResources;
  reclaimSpace: RcloneSpaceReclaimer;
  stopReclaimTimer: () => void;
} {
  const records = new FileResourceRecords(
    options.snapshot,
    path.join(options.hostDir, JOB_RUNTIME_FILES.resources),
  );
  const targetFreeGb = options.snapshot.minDiskSpaceGb ?? 0;
  const imageCache = new ImageCache(
    options.orchestration,
    records,
    options.snapshot.marketImages,
  );
  const infraImages = buildInfraProtectedImages(options);
  const dynamicImages = new Set<string>();
  const dynamicVolumes = new Set<string>();
  let volumeCache: VolumeCache;

  const protectedResources = () =>
    collectProtectedJobResources(options.getActiveDefinition(), {
      project: options.getProject() || undefined,
      infraImages: [...infraImages, ...dynamicImages],
      activeVolumes: [...(volumeCache?.activeProtectedVolumes ?? []), ...dynamicVolumes],
    });

  const reclaimer = new DiskSpaceReclaimer({
    orchestration: options.orchestration,
    records,
    getMarketImages: () => imageCache.marketImages,
    getMarketVolumes: () => volumeCache.marketVolumeKeys,
    protectedImages: () => protectedResources().images,
    protectedVolumes: () => protectedResources().volumes,
  });

  volumeCache = new VolumeCache(
    options.orchestration,
    records,
    options.resourceManagerImage,
    {
      marketVolumes: options.snapshot.marketVolumes,
      progressBarReporter: createLoggingProxy(new ProgressBarReporter()),
      reclaimSocketDir: options.hostDir,
      onReclaim: (neededBytes) =>
        reclaimer.reclaim(targetFreeGb, true, { neededBytes }),
    },
  );

  const resources = createJobResources(
    options.orchestration,
    imageCache,
    volumeCache,
    options.store,
    {
      reclaimer,
      targetFreeGb,
      onImageUsed: (image) => dynamicImages.add(image),
      onVolumeUsed: (keys) => addAll(dynamicVolumes, keys),
    },
  );

  const reclaimTimer = startHourlyReclaimTimer(reclaimer, targetFreeGb);
  return {
    resources,
    reclaimSpace: (reclaimOptions) =>
      reclaimer.reclaim(targetFreeGb, true, reclaimOptions),
    stopReclaimTimer: () => clearInterval(reclaimTimer),
  };
}

function addAll(target: Set<string>, items: Iterable<string>): void {
  for (const item of items) target.add(item);
}

function buildInfraProtectedImages(
  options: CreateJobRuntimeResourcesOptions,
): string[] {
  return [
    ...(options.snapshot.protectedImages ?? []),
    options.frpImage,
    options.resourceManagerImage,
    ...(options.rcloneImage ? [options.rcloneImage] : []),
  ];
}

function startHourlyReclaimTimer(
  reclaimer: DiskSpaceReclaimer,
  targetFreeGb: number,
): NodeJS.Timeout {
  const timer = setInterval(() => {
    void reclaimer.reclaim(targetFreeGb, true).catch((error) => {
      console.error(`Periodic disk reclamation failed: ${describeError(error)}`);
    });
  }, HOURLY_RECLAIM_INTERVAL_MS);
  timer.unref();
  return timer;
}
