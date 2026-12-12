import { describe, expect, it, vi } from 'vitest';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { GIB } from '../reclaim/diskSpace.js';
import { createResourceName } from '../helpers/createResourceName.js';
import type { ImageCache } from '../ImageCache.js';
import { createJobResources, type JobReclaimConfig } from '../jobResources.js';
import { DiskSpaceReclaimer } from '../reclaim/DiskSpaceReclaimer.js';
import type { ResourceHistory, ResourceRecords, VolumeResource } from '../records.js';
import { ResourceDownloadError, type VolumeCache } from '../VolumeCache.js';

const RESOURCE = { type: 'HF', repo: 'org/model', target: '/model' } as any;
/** A shared, unclaimed resource's key. */
const KEY = createResourceName(RESOURCE);

function fixture(reauth = false) {
  const orchestration = { pullImage: vi.fn().mockResolvedValue(undefined) };
  const images = {
    requiresReauth: vi.fn(() => reauth),
    setImage: vi.fn().mockResolvedValue(undefined),
  };
  const volumes = {
    resourceManagerImage: 'resource-manager:1',
    resolveResourceKey: vi.fn(() => KEY),
    createRemoteVolume: vi.fn().mockResolvedValue('vol'),
    hasVolume: vi.fn().mockResolvedValue(true),
    getVolume: vi.fn().mockResolvedValue('vol'),
  };
  const store = { updateOpStateError: vi.fn() };
  const resources = createJobResources(
    orchestration as any,
    images as any,
    volumes as any,
    store,
  );
  return { orchestration, images, volumes, store, resources };
}

describe('createJobResources', () => {
  it('re-pulls a private image another project owns, and records it as this project’s', async () => {
    const { orchestration, images, resources } = fixture(true);
    const auth = { username: 'u', password: 'p' } as any;
    const controller = new AbortController();

    await resources.pullImage('private', { auth, controller, project: 'p1' });

    expect(images.requiresReauth).toHaveBeenCalledWith('private', 'p1');
    expect(orchestration.pullImage).toHaveBeenCalledWith('private', auth, controller, true);
    expect(images.setImage).toHaveBeenCalledWith('private', true, 'p1');
  });

  it('records a public image as owned by no project', async () => {
    const { orchestration, images, resources } = fixture();

    await resources.pullImage('public', { project: 'p1' });

    expect(orchestration.pullImage).toHaveBeenCalledWith('public', undefined, undefined, false);
    expect(images.setImage).toHaveBeenCalledWith('public', false, undefined);
  });

  it('pulls the resource manager, then mounts each resource’s volume read-only', async () => {
    const { orchestration, volumes, resources } = fixture();
    const controller = new AbortController();

    const mounts = await resources.getResourceVolumes(
      [RESOURCE],
      controller,
      { id: 'job', opIndex: 0 },
      'p1',
    );

    expect(mounts).toEqual([{ name: 'vol', dest: '/model', readonly: true }]);
    expect(orchestration.pullImage).toHaveBeenCalledWith(
      'resource-manager:1',
      undefined,
      controller,
      false,
    );
    expect(orchestration.pullImage.mock.invocationCallOrder[0]).toBeLessThan(
      volumes.createRemoteVolume.mock.invocationCallOrder[0],
    );
    expect(volumes.createRemoteVolume).toHaveBeenCalledWith(
      RESOURCE,
      controller,
      KEY,
      undefined,
    );
  });

  it('records a failed download’s reasons as the op’s errors', async () => {
    const { volumes, store, resources } = fixture();
    const failure = new ResourceDownloadError('download failed', ['a', 'b']);
    volumes.createRemoteVolume.mockRejectedValue(failure);

    await expect(
      resources.getResourceVolumes([RESOURCE], new AbortController(), { id: 'job', opIndex: 1 }, 'p'),
    ).rejects.toBe(failure);
    expect(store.updateOpStateError.mock.calls).toEqual([
      ['job', 1, { event: 'resource-error', message: 'a' }],
      ['job', 1, { event: 'resource-error', message: 'b' }],
    ]);
  });

  describe('disk space reclamation and ENOSPC retry', () => {
    function reclaimFixture(options: {
      hasImage?: boolean;
      reauth?: boolean;
      targetFreeGb?: number;
      initialFreeBytes?: number;
      trackedImages?: Record<string, ResourceHistory>;
      trackedVolumes?: Record<string, VolumeResource>;
    } = {}) {
      const trackedImages = { ...options.trackedImages };
      const trackedVolumes = { ...options.trackedVolumes };
      let freeBytes = options.initialFreeBytes ?? 5 * GIB;

      const records: ResourceRecords = {
        listImageResources: () => trackedImages,
        getImageResource: (k) => trackedImages[k],
        updateImageResource: (k, f) => {
          trackedImages[k] = { ...trackedImages[k], ...f } as ResourceHistory;
        },
        deleteImageResource: (k) => {
          delete trackedImages[k];
        },
        listVolumeResources: () => trackedVolumes,
        getVolumeResource: (k) => trackedVolumes[k],
        updateVolumeResource: (k, f) => {
          trackedVolumes[k] = { ...trackedVolumes[k], ...f } as VolumeResource;
        },
        deleteVolumeResource: (k) => {
          delete trackedVolumes[k];
        },
      };

      const orchestration = {
        hasImage: vi.fn(async () => options.hasImage ?? false),
        pullImage: vi.fn().mockResolvedValue(undefined),
        deleteImage: vi.fn(async () => {
          freeBytes += 20 * GIB;
        }),
        deleteVolume: vi.fn(async () => {
          freeBytes += 20 * GIB;
        }),
        getConnection: vi.fn(),
      };

      const reclaimer = new DiskSpaceReclaimer({
        orchestration,
        records,
        getFreeBytes: async () => freeBytes,
        log: { log: vi.fn(), warn: vi.fn() },
      });
      const reclaimSpy = vi.spyOn(reclaimer, 'reclaim');

      const images = {
        requiresReauth: vi.fn(() => options.reauth ?? false),
        setImage: vi.fn().mockResolvedValue(undefined),
      };
      const volumes = {
        resourceManagerImage: 'resource-manager:1',
        resolveResourceKey: vi.fn(() => KEY),
        createRemoteVolume: vi.fn().mockResolvedValue('active-vol'),
        hasVolume: vi.fn().mockResolvedValue(true),
        getVolume: vi.fn().mockResolvedValue('active-vol'),
      };
      const store = { updateOpStateError: vi.fn() };
      const reclaim: JobReclaimConfig = {
        reclaimer,
        targetFreeGb: options.targetFreeGb ?? 20,
      };
      const resources = createJobResources(
        orchestration as unknown as ContainerOrchestrationInterface,
        images as unknown as ImageCache,
        volumes as unknown as VolumeCache,
        store,
        reclaim,
      );

      return {
        orchestration,
        images,
        volumes,
        store,
        resources,
        reclaimer,
        reclaimSpy,
        trackedImages,
        trackedVolumes,
      };
    }

    it('reclaims before pulling an uncached image and skips pre-pull reclaim on cache hit', async () => {
      const f = reclaimFixture({
        hasImage: false,
        trackedImages: {
          'old:1': { lastUsed: new Date(1), usage: 1, required: false },
        },
      });

      await f.resources.pullImage('fresh:1');

      expect(f.reclaimSpy).toHaveBeenCalledWith(20, true, {
        protectedImages: ['fresh:1'],
        protectedVolumes: [],
      });
      expect(f.trackedImages['old:1']).toBeUndefined();

      f.reclaimSpy.mockClear();
      f.orchestration.hasImage.mockResolvedValue(true);

      await f.resources.pullImage('cached:1');
      expect(f.reclaimSpy).not.toHaveBeenCalled();
    });

    it('evicts and retries once when pullImage fails with ENOSPC', async () => {
      const f = reclaimFixture({
        hasImage: false,
        initialFreeBytes: 50 * GIB,
        trackedImages: {
          'stale:1': { lastUsed: new Date(1), usage: 1, required: false },
        },
      });
      f.orchestration.pullImage
        .mockRejectedValueOnce(new Error('write /var/lib/docker: no space left on device'))
        .mockResolvedValueOnce(undefined);

      await f.resources.pullImage('huge:1');

      expect(f.orchestration.pullImage).toHaveBeenCalledTimes(2);
      expect(f.orchestration.deleteImage).toHaveBeenCalledWith('stale:1');
      expect(f.images.setImage).toHaveBeenCalledWith('huge:1', false, undefined);
    });

    it('fails cleanly without retrying when pullImage hits ENOSPC and nothing can be evicted', async () => {
      const f = reclaimFixture({
        hasImage: false,
        initialFreeBytes: 50 * GIB,
        trackedImages: {},
      });
      const noSpace = new Error('ENOSPC: no space left on device');
      f.orchestration.pullImage.mockRejectedValue(noSpace);

      await expect(f.resources.pullImage('huge:1')).rejects.toBe(noSpace);
      expect(f.orchestration.pullImage).toHaveBeenCalledTimes(1);
    });

    it('reclaims before download, retries once on ENOSPC, and protects the active download volume', async () => {
      const f = reclaimFixture({
        hasImage: true,
        initialFreeBytes: 50 * GIB,
        trackedVolumes: {
          [KEY]: {
            volume: 'active-vol',
            lastUsed: new Date(1),
            usage: 0,
            required: false,
            pending: true,
          },
          'older-other': {
            volume: 'other-vol',
            lastUsed: new Date(2),
            usage: 1,
            required: false,
          },
        },
      });
      f.volumes.createRemoteVolume
        .mockRejectedValueOnce(
          new ResourceDownloadError('download failed', ['No space left on device']),
        )
        .mockResolvedValueOnce('active-vol');

      const mounts = await f.resources.getResourceVolumes(
        [RESOURCE],
        new AbortController(),
        { id: 'job', opIndex: 0 },
        'p1',
      );

      expect(mounts).toEqual([{ name: 'active-vol', dest: '/model', readonly: true }]);
      expect(f.volumes.createRemoteVolume).toHaveBeenCalledTimes(2);
      // Even though KEY had an older timestamp than 'older-other', it was protected during ENOSPC eviction.
      expect(f.orchestration.deleteVolume).toHaveBeenCalledWith('other-vol');
      expect(f.orchestration.deleteVolume).not.toHaveBeenCalledWith('active-vol');
      expect(f.trackedVolumes[KEY]).toBeDefined();
      expect(f.trackedVolumes['older-other']).toBeUndefined();
    });

    it('records op errors and does not retry when download fails with ENOSPC and nothing is evictable', async () => {
      const f = reclaimFixture({
        hasImage: true,
        initialFreeBytes: 50 * GIB,
        trackedVolumes: {
          [KEY]: {
            volume: 'active-vol',
            lastUsed: new Date(1),
            usage: 0,
            required: false,
            pending: true,
          },
        },
      });
      const failure = new ResourceDownloadError('download failed', ['ENOSPC']);
      f.volumes.createRemoteVolume.mockRejectedValue(failure);

      await expect(
        f.resources.getResourceVolumes(
          [RESOURCE],
          new AbortController(),
          { id: 'job', opIndex: 2 },
          'p1',
        ),
      ).rejects.toBe(failure);

      expect(f.volumes.createRemoteVolume).toHaveBeenCalledTimes(1);
      expect(f.store.updateOpStateError).toHaveBeenCalledWith('job', 2, {
        event: 'resource-error',
        message: 'ENOSPC',
      });
    });
  });
});
