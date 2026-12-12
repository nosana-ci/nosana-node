import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import {
  GIB,
  type ResourceHistory,
  type VolumeResource,
} from '@nosana/job-runtime/resources';

import { configs } from '../../../configs/configs.js';
import type { NodeRepository } from '../../../repository/NodeRepository.js';
import { HostManager } from '../../market/hostManager.js';
import { ResourceManager } from '../resourceManager.js';

/**
 * A job's sidecar works on a copy of the node's cache records: the node hands
 * it a snapshot, leaves the cache alone while it runs, and writes back what it
 * changed once it is over.
 */

const OLD = new Date(0);

function makeSubject(initialFreeBytes = 100 * GIB) {
  let freeBytes = initialFreeBytes;
  const images: Record<string, ResourceHistory> = {
    ubuntu: { lastUsed: OLD, usage: 1, required: false },
  };
  const volumes: Record<string, VolumeResource> = {
    'hf:org/model': { volume: 'v1', lastUsed: OLD, usage: 1, required: false },
  };
  const repository = {
    listImageResources: vi.fn(() => images),
    getImagesResources: vi.fn(() => images),
    listVolumeResources: vi.fn(() => volumes),
    getVolumesResources: vi.fn(() => volumes),
    getImageResource: vi.fn((k: string) => images[k]),
    updateImageResource: vi.fn(
      (k: string, f: Partial<ResourceHistory>) =>
        (images[k] = { ...images[k], ...f } as ResourceHistory),
    ),
    deleteImageResource: vi.fn((k: string) => delete images[k]),
    getVolumeResource: vi.fn((k: string) => volumes[k]),
    updateVolumeResource: vi.fn(
      (k: string, f: Partial<VolumeResource>) =>
        (volumes[k] = { ...volumes[k], ...f } as VolumeResource),
    ),
    deleteVolumeResource: vi.fn((k: string) => delete volumes[k]),
    getContainersResources: vi.fn(() => ({})),
  };
  const orchestration = {
    hasImage: vi.fn(async () => true),
    pullImage: vi.fn(async () => undefined),
    deleteImage: vi.fn(async () => {
      freeBytes += 25 * GIB;
    }),
    listVolumes: vi.fn(async () =>
      Object.values(volumes).map((entry) => ({ Name: entry.volume })),
    ),
    deleteVolume: vi.fn(async () => {
      freeBytes += 25 * GIB;
    }),
    getConnection: vi.fn(),
  };
  const manager = new ResourceManager(
    orchestration as unknown as ContainerOrchestrationInterface,
    repository as unknown as NodeRepository,
    { getFreeBytes: async () => freeBytes },
  );
  return {
    images,
    volumes,
    repository,
    orchestration,
    manager,
    setFreeBytes: (bytes: number) => {
      freeBytes = bytes;
    },
  };
}

describe('the job cache handoff', () => {
  let subject: ReturnType<typeof makeSubject>;

  beforeEach(() => {
    subject = makeSubject();
  });

  afterEach(() => {
    subject.manager.stopPeriodicSweep();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('hands a job the node’s records, configured minDiskSpaceGb, and protected infra images', () => {
    const { jobRuntime, frp, resourceManager, rclone, minDiskSpace } = configs();
    expect(subject.manager.jobCacheSnapshot()).toEqual({
      images: subject.images,
      volumes: subject.volumes,
      marketImages: [],
      marketVolumes: [],
      minDiskSpaceGb: minDiskSpace,
      protectedImages: [
        jobRuntime.containerImage,
        frp.containerImage,
        resourceManager.containerImage,
        rclone.containerImage,
      ].filter(Boolean),
    });
  });

  it('writes back what a job changed, including null image and volume deletions', () => {
    const before = Date.now();

    subject.manager.applyJobCacheChanges({
      version: 1,
      images: {
        'pytorch:2': { lastUsed: OLD, usage: 1, required: false, project: 'p' },
        ubuntu: null,
      },
      volumes: {
        's3:new': { volume: 'v2', lastUsed: OLD, usage: 1, required: false },
        'hf:org/model': null,
      },
    });

    expect(subject.images['pytorch:2'].project).toBe('p');
    expect(subject.images['pytorch:2'].lastUsed.getTime()).toBeGreaterThanOrEqual(before);
    expect(subject.images.ubuntu).toBeUndefined();
    expect(subject.volumes['s3:new'].lastUsed.getTime()).toBeGreaterThanOrEqual(before);
    expect(subject.volumes['hf:org/model']).toBeUndefined();
  });

  it('expires nothing while a job still runs on its copy', async () => {
    await subject.manager.resyncResourcesDB('live-job');

    expect(subject.orchestration.deleteImage).not.toHaveBeenCalled();
    expect(subject.orchestration.deleteVolume).not.toHaveBeenCalled();
    expect(subject.images.ubuntu).toBeDefined();
  });

  it('expires what has gone unused between jobs', async () => {
    await subject.manager.resyncResourcesDB();

    expect(subject.orchestration.deleteImage).toHaveBeenCalledWith('ubuntu');
    expect(subject.orchestration.deleteVolume).toHaveBeenCalledWith('v1');
  });

  it('reads min_disk_space_gb from host-manager with .env fallback and exposes it in jobCacheSnapshot', async () => {
    const getMarket = vi.spyOn(HostManager, 'getMarketRequiredResources');

    getMarket.mockResolvedValueOnce({
      required_images: [],
      required_remote_resources: [],
      min_disk_space_gb: 60,
    });
    await subject.manager.fetchMarketRequiredResources('market-a');
    expect(subject.manager.minDiskSpaceGb).toBe(60);
    expect(subject.manager.jobCacheSnapshot().minDiskSpaceGb).toBe(60);

    // 0 explicitly disables proactive eviction rather than falling back.
    getMarket.mockResolvedValueOnce({
      required_images: [],
      required_remote_resources: [],
      min_disk_space_gb: 0,
    });
    await subject.manager.fetchMarketRequiredResources('market-b');
    expect(subject.manager.minDiskSpaceGb).toBe(0);

    // null falls back to .env MIN_DISK_SPACE.
    getMarket.mockResolvedValueOnce({
      required_images: [],
      required_remote_resources: [],
      min_disk_space_gb: null,
    });
    await subject.manager.fetchMarketRequiredResources('market-c');
    expect(subject.manager.minDiskSpaceGb).toBe(configs().minDiskSpace);
  });

  it('reclaims LRU non-market resources during resyncResourcesDB before market prefetch, sparing market and infra images', async () => {
    const recent = new Date();
    const olderRecent = new Date(Date.now() - 60_000);
    const oldestRecent = new Date(Date.now() - 120_000);
    subject = makeSubject(5 * GIB);
    delete subject.images.ubuntu;
    delete subject.volumes['hf:org/model'];

    const infraImage = configs().jobRuntime.containerImage;
    subject.images[infraImage] = { lastUsed: oldestRecent, usage: 1, required: false };
    subject.images['market:1'] = { lastUsed: oldestRecent, usage: 1, required: true };
    subject.images['recent-lru:1'] = { lastUsed: olderRecent, usage: 1, required: false };
    subject.images['recent-newer:1'] = { lastUsed: recent, usage: 1, required: false };

    const getMarket = vi
      .spyOn(HostManager, 'getMarketRequiredResources')
      .mockResolvedValue({
        required_images: [{ name: 'market:1' }],
        required_remote_resources: [],
        min_disk_space_gb: 25,
      });

    // Seed required_market first
    await subject.manager.fetchMarketRequiredResources('market-1');
    getMarket.mockClear();

    const callOrder: string[] = [];
    subject.orchestration.deleteImage.mockImplementation(async (img: string) => {
      callOrder.push(`delete:${img}`);
      subject.setFreeBytes(30 * GIB);
    });
    getMarket.mockImplementation(async () => {
      callOrder.push('fetchMarket');
      return {
        required_images: [{ name: 'market:1' }],
        required_remote_resources: [],
        min_disk_space_gb: 25,
      };
    });

    await subject.manager.resyncResourcesDB();

    expect(callOrder).toEqual(['delete:recent-lru:1', 'fetchMarket']);
    expect(subject.images[infraImage]).toBeDefined();
    expect(subject.images['market:1']).toBeDefined();
    expect(subject.images['recent-newer:1']).toBeDefined();
    expect(subject.images['recent-lru:1']).toBeUndefined();
  });

  it('runs periodic idle sweep only when idle and stops cleanly on stopPeriodicSweep', async () => {
    vi.useFakeTimers();
    subject = makeSubject(5 * GIB);
    delete subject.images.ubuntu;
    delete subject.volumes['hf:org/model'];
    subject.images['stale-recent'] = {
      lastUsed: new Date(Date.now() - 60_000),
      usage: 1,
      required: false,
    };

    let idle = false;
    subject.manager.startPeriodicSweep(() => idle, 1000);

    // Tick while busy: must not touch resources.
    await vi.advanceTimersByTimeAsync(1000);
    expect(subject.orchestration.deleteImage).not.toHaveBeenCalled();

    // Tick while idle: reclaims under disk pressure.
    idle = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(subject.orchestration.deleteImage).toHaveBeenCalledWith('stale-recent');

    // Stop sweep and add another low-space item: must not fire again.
    subject.manager.stopPeriodicSweep();
    subject.setFreeBytes(5 * GIB);
    subject.images['after-stop'] = {
      lastUsed: new Date(Date.now() - 60_000),
      usage: 1,
      required: false,
    };
    await vi.advanceTimersByTimeAsync(5000);
    expect(subject.orchestration.deleteImage).toHaveBeenCalledTimes(1);
  });
});
