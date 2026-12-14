import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { JobDefinition } from '@nosana/kit';
import { describe, expect, it, vi } from 'vitest';
import { OperationError } from '@nosana/common';

import { createJobRuntimeResources } from '../createJobRuntimeResources.js';

import {
  GIB,
  isNoSpaceError,
  probeContainerStorageFreeBytes,
} from '../reclaim/diskSpace.js';
import { createResourceName } from '../helpers/createResourceName.js';
import { collectProtectedJobResources } from '../reclaim/protectedJobResources.js';
import { DiskSpaceReclaimer } from '../reclaim/DiskSpaceReclaimer.js';
import type {
  ResourceHistory,
  ResourceRecords,
  VolumeResource,
} from '../records.js';
import { ResourceDownloadError } from '../VolumeCache.js';

function makeHarness(options: {
  images?: Record<string, ResourceHistory>;
  volumes?: Record<string, VolumeResource>;
  marketImages?: string[];
  marketVolumes?: string[];
  protectedImages?: string[];
  protectedVolumes?: string[];
  initialFreeBytes: number;
  freedPerKey?: Record<string, number>;
  failDelete?: Set<string>;
}) {
  const images: Record<string, ResourceHistory> = { ...options.images };
  const volumes: Record<string, VolumeResource> = { ...options.volumes };
  const deletedOrder: string[] = [];
  let freeBytes = options.initialFreeBytes;

  const records: ResourceRecords = {
    listImageResources: () => images,
    getImageResource: (k) => images[k],
    updateImageResource: (k, f) => {
      images[k] = { ...images[k], ...f } as ResourceHistory;
    },
    deleteImageResource: (k) => {
      delete images[k];
    },
    listVolumeResources: () => volumes,
    getVolumeResource: (k) => volumes[k],
    updateVolumeResource: (k, f) => {
      volumes[k] = { ...volumes[k], ...f } as VolumeResource;
    },
    deleteVolumeResource: (k) => {
      delete volumes[k];
    },
  };

  const orchestration = {
    getConnection: vi.fn(),
    deleteImage: vi.fn(async (image: string) => {
      if (options.failDelete?.has(image)) {
        const err = Object.assign(new Error('conflict: image is in use'), {
          statusCode: 409,
        });
        throw err;
      }
      deletedOrder.push(`image:${image}`);
      freeBytes += options.freedPerKey?.[image] ?? 0;
    }),
    deleteVolume: vi.fn(async (volume: string) => {
      if (options.failDelete?.has(volume)) {
        const err = Object.assign(new Error('conflict: volume is in use'), {
          statusCode: 409,
        });
        throw err;
      }
      deletedOrder.push(`volume:${volume}`);
      freeBytes += options.freedPerKey?.[volume] ?? 0;
    }),
  };

  const log = { log: vi.fn(), warn: vi.fn() };

  const reclaimer = new DiskSpaceReclaimer({
    orchestration,
    records,
    getMarketImages: () => options.marketImages ?? [],
    getMarketVolumes: () => options.marketVolumes ?? [],
    protectedImages: () => options.protectedImages ?? [],
    protectedVolumes: () => options.protectedVolumes ?? [],
    getFreeBytes: async () => freeBytes,
    log,
  });

  return {
    images,
    volumes,
    deletedOrder,
    orchestration,
    reclaimer,
    log,
    setFreeBytes: (bytes: number) => {
      freeBytes = bytes;
    },
  };
}

describe('DiskSpaceReclaimer', () => {
  it('evicts tracked volumes and images in unified LRU order (oldest first, Date or ISO string)', async () => {
    const h = makeHarness({
      initialFreeBytes: 5 * GIB,
      images: {
        'img-mid': {
          lastUsed: new Date('2026-01-02T00:00:00Z'),
          usage: 1,
          required: false,
        },
        'img-newest': {
          lastUsed: '2026-01-04T00:00:00Z' as unknown as Date,
          usage: 1,
          required: false,
        },
      },
      volumes: {
        'vol-oldest': {
          volume: 'docker-vol-oldest',
          lastUsed: '2026-01-01T00:00:00Z' as unknown as Date,
          usage: 1,
          required: false,
        },
        'vol-third': {
          volume: 'docker-vol-third',
          lastUsed: new Date('2026-01-03T00:00:00Z'),
          usage: 1,
          required: false,
        },
      },
      freedPerKey: {
        'docker-vol-oldest': 8 * GIB,
        'img-mid': 8 * GIB,
        'docker-vol-third': 8 * GIB,
        'img-newest': 8 * GIB,
      },
    });

    const result = await h.reclaimer.reclaim(20, false);

    expect(result).toEqual({
      ok: true,
      evicted: 2,
      freedBytes: 16 * GIB,
      freeBytes: 21 * GIB,
    });
    expect(h.deletedOrder).toEqual(['volume:docker-vol-oldest', 'image:img-mid']);
    expect(h.volumes['vol-oldest']).toBeUndefined();
    expect(h.images['img-mid']).toBeUndefined();
    expect(h.volumes['vol-third']).toBeDefined();
    expect(h.images['img-newest']).toBeDefined();
  });

  it('evicts Tier 1 (non-market) before Tier 2 (market-required) and skips Tier 2 when pruneRequired is false', async () => {
    const h = makeHarness({
      initialFreeBytes: 5 * GIB,
      images: {
        'market-img': {
          lastUsed: new Date('2026-01-01T00:00:00Z'),
          usage: 1,
          required: true,
        },
        'non-market-img': {
          lastUsed: new Date('2026-01-05T00:00:00Z'),
          usage: 1,
          required: false,
        },
      },
      volumes: {
        'market-vol': {
          volume: 'dv-market',
          lastUsed: new Date('2026-01-02T00:00:00Z'),
          usage: 1,
          required: false,
        },
      },
      marketVolumes: ['market-vol'],
      freedPerKey: {
        'non-market-img': 5 * GIB,
        'market-img': 10 * GIB,
        'dv-market': 10 * GIB,
      },
    });

    const first = await h.reclaimer.reclaim(20, false);
    expect(first).toEqual({
      ok: false,
      evicted: 1,
      freedBytes: 5 * GIB,
      freeBytes: 10 * GIB,
    });
    expect(h.deletedOrder).toEqual(['image:non-market-img']);
    expect(h.images['market-img']).toBeDefined();
    expect(h.volumes['market-vol']).toBeDefined();

    // Now allow Tier 2 fallback: evicts oldest market resource first and stops once satisfied.
    const second = await h.reclaimer.reclaim(20, true);
    expect(second).toEqual({
      ok: true,
      evicted: 1,
      freedBytes: 10 * GIB,
      freeBytes: 20 * GIB,
    });
    expect(h.deletedOrder).toEqual(['image:non-market-img', 'image:market-img']);
    expect(h.volumes['market-vol']).toBeDefined();
  });

  it('never evicts protected images or volumes (matched by resource key OR Docker volume name)', async () => {
    const h = makeHarness({
      initialFreeBytes: 1 * GIB,
      images: {
        'infra:1': { lastUsed: new Date(1), usage: 1, required: false },
        'job-img:1': { lastUsed: new Date(2), usage: 1, required: false },
        'evictable:1': { lastUsed: new Date(5), usage: 1, required: false },
      },
      volumes: {
        'key-protected': {
          volume: 'dv-1',
          lastUsed: new Date(3),
          usage: 1,
          required: false,
        },
        'name-protected': {
          volume: 'dv-active',
          lastUsed: new Date(4),
          usage: 1,
          required: false,
        },
      },
      protectedImages: ['infra:1'],
      protectedVolumes: ['dv-active'],
      freedPerKey: { 'evictable:1': 5 * GIB },
    });

    const result = await h.reclaimer.reclaim(20, true, {
      protectedImages: ['job-img:1'],
      protectedVolumes: ['key-protected'],
    });

    expect(result.evicted).toBe(1);
    expect(result.ok).toBe(false);
    expect(h.deletedOrder).toEqual(['image:evictable:1']);
    expect(h.images['infra:1']).toBeDefined();
    expect(h.images['job-img:1']).toBeDefined();
    expect(h.volumes['key-protected']).toBeDefined();
    expect(h.volumes['name-protected']).toBeDefined();
  });

  it('skips in-use resources on 409 conflict without removing their DB record or aborting the sweep', async () => {
    const h = makeHarness({
      initialFreeBytes: 5 * GIB,
      volumes: {
        'in-use-vol': {
          volume: 'dv-busy',
          lastUsed: new Date(1),
          usage: 1,
          required: false,
        },
        'free-vol': {
          volume: 'dv-free',
          lastUsed: new Date(2),
          usage: 1,
          required: false,
        },
      },
      failDelete: new Set(['dv-busy']),
      freedPerKey: { 'dv-free': 15 * GIB },
    });

    const result = await h.reclaimer.reclaim(20, false);

    expect(result).toEqual({
      ok: true,
      evicted: 1,
      freedBytes: 15 * GIB,
      freeBytes: 20 * GIB,
    });
    expect(h.volumes['in-use-vol']).toBeDefined();
    expect(h.volumes['free-vol']).toBeUndefined();
    expect(h.log.warn).toHaveBeenCalledOnce();
  });

  it('disables proactive eviction when targetFreeGb is 0 and no neededBytes/forceEvictOne is set', async () => {
    const h = makeHarness({
      initialFreeBytes: 100,
      images: {
        old: { lastUsed: new Date(1), usage: 1, required: false },
      },
    });

    const result = await h.reclaimer.reclaim(0, true);

    expect(result).toEqual({
      ok: true,
      evicted: 0,
      freedBytes: 0,
      freeBytes: 100,
    });
    expect(h.orchestration.deleteImage).not.toHaveBeenCalled();
  });

  it('adds neededBytes on top of targetFreeGb', async () => {
    const h = makeHarness({
      initialFreeBytes: 10 * GIB,
      volumes: {
        v1: { volume: 'dv-1', lastUsed: new Date(1), usage: 1, required: false },
        v2: { volume: 'dv-2', lastUsed: new Date(2), usage: 1, required: false },
      },
      freedPerKey: { 'dv-1': 5 * GIB, 'dv-2': 5 * GIB },
    });

    // targetFreeGb = 10 GiB (already met), plus neededBytes = 8 GiB -> needs 18 GiB total
    const result = await h.reclaimer.reclaim(10, false, {
      neededBytes: 8 * GIB,
    });

    expect(result).toEqual({
      ok: true,
      evicted: 2,
      freedBytes: 10 * GIB,
      freeBytes: 20 * GIB,
    });
  });

  it('evicts at least one candidate when forceEvictOne is true even if already above target', async () => {
    const h = makeHarness({
      initialFreeBytes: 50 * GIB,
      images: {
        oldest: { lastUsed: new Date(1), usage: 1, required: false },
        newer: { lastUsed: new Date(2), usage: 1, required: false },
      },
      freedPerKey: { oldest: 2 * GIB },
    });

    const result = await h.reclaimer.reclaim(20, true, { forceEvictOne: true });

    expect(result).toEqual({
      ok: true,
      evicted: 1,
      freedBytes: 2 * GIB,
      freeBytes: 52 * GIB,
    });
    expect(h.deletedOrder).toEqual(['image:oldest']);
    expect(h.images.newer).toBeDefined();
  });

  it('serializes concurrent reclaim calls single-flight without double-evicting', async () => {
    let releaseFirstDelete!: () => void;
    const firstDeleteStarted = new Promise<void>((resolve) => {
      releaseFirstDelete = resolve;
    });
    let unblockDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      unblockDelete = resolve;
    });

    const h = makeHarness({
      initialFreeBytes: 5 * GIB,
      images: {
        a: { lastUsed: new Date(1), usage: 1, required: false },
        b: { lastUsed: new Date(2), usage: 1, required: false },
      },
      freedPerKey: { a: 20 * GIB, b: 20 * GIB },
    });

    h.orchestration.deleteImage.mockImplementationOnce(async () => {
      releaseFirstDelete();
      await deleteGate;
      h.deletedOrder.push('image:a');
      h.setFreeBytes(25 * GIB);
    });

    const p1 = h.reclaimer.reclaim(20, false);
    await firstDeleteStarted;
    const p2 = h.reclaimer.reclaim(20, false);

    // Second call must wait for the first to finish rather than racing on 'a' or 'b'.
    expect(h.orchestration.deleteImage).toHaveBeenCalledTimes(1);

    unblockDelete();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toEqual({
      ok: true,
      evicted: 1,
      freedBytes: 20 * GIB,
      freeBytes: 25 * GIB,
    });
    expect(r2).toEqual({
      ok: true,
      evicted: 0,
      freedBytes: 0,
      freeBytes: 25 * GIB,
    });
    expect(h.images.b).toBeDefined();
  });
});

describe('probeContainerStorageFreeBytes', () => {
  it('probes DockerRootDir when accessible', async () => {
    const statfs = vi.fn(async (target: string) => {
      expect(target).toBe('/var/lib/docker');
      return { bavail: 1000n, bsize: 4096n };
    });
    const orchestration = {
      getConnection: () => ({
        info: async () => ({ DockerRootDir: '/var/lib/docker' }),
      }),
    };

    const bytes = await probeContainerStorageFreeBytes(orchestration, statfs);
    expect(bytes).toBe(4_096_000);
  });

  it('probes Podman store.graphRoot and falls back to / when rootDir is unreadable inside a container', async () => {
    const statfs = vi.fn(async (target: string) => {
      if (target === '/var/lib/containers/storage') {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return { bavail: 500, bsize: 4096 };
    });
    const orchestration = {
      getConnection: () => ({
        info: async () => ({ store: { graphRoot: '/var/lib/containers/storage' } }),
      }),
    };

    const bytes = await probeContainerStorageFreeBytes(orchestration, statfs);
    expect(bytes).toBe(2_048_000);
    expect(statfs).toHaveBeenCalledWith('/var/lib/containers/storage');
    expect(statfs).toHaveBeenCalledWith('/');
  });
});

describe('isNoSpaceError', () => {
  it('detects ENOSPC codes, messages, wrapped OperationError causes, and ResourceDownloadError.reported', () => {
    expect(isNoSpaceError(Object.assign(new Error('write'), { code: 'ENOSPC' }))).toBe(true);
    expect(isNoSpaceError(new Error('write /tmp/a: no space left on device'))).toBe(true);
    expect(
      isNoSpaceError(
        OperationError.wrap(new Error('failed to extract layer: ENOSPC'), 'image-pull-error'),
      ),
    ).toBe(true);
    expect(
      isNoSpaceError(
        new ResourceDownloadError('download failed', ['No space left on device']),
      ),
    ).toBe(true);
    expect(isNoSpaceError(new Error('connection reset by peer'))).toBe(false);
    expect(isNoSpaceError(null)).toBe(false);
  });
});

describe('collectProtectedJobResources', () => {
  it('collects infra images, definition images, shared and project-scoped resource keys, and active volumes', () => {
    const hf = { type: 'HF' as const, repo: 'org/model', target: '/model' };
    const definition = {
      version: '0.1',
      type: 'container',
      global: { image: 'global:1' },
      ops: [
        {
          type: 'container/run',
          id: 'op1',
          args: {
            image: 'op-img:1',
            trusted_execution_env: true,
            resources: [hf],
          },
        },
      ],
    } as unknown as JobDefinition;

    const result = collectProtectedJobResources(definition, {
      project: 'proj-1',
      infraImages: ['frpc:1', 'resource-manager:1'],
      activeVolumes: ['active-vol-name'],
    });

    const hfKey = createResourceName(hf);
    expect([...result.images].sort()).toEqual([
      'busybox',
      'frpc:1',
      'global:1',
      'op-img:1',
      'resource-manager:1',
    ]);
    expect([...result.volumes].sort()).toEqual(
      ['active-vol-name', hfKey, `${hfKey}::proj-1`].sort(),
    );
  });
});

describe('createJobRuntimeResources', () => {
  it('protects snapshot.protectedImages (e.g. job-runtime) from mid-job reclamation', async () => {
    const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-reclaim-test-'));
    const deletedImages: string[] = [];
    const orchestration = {
      hasImage: vi.fn(async () => false),
      pullImage: vi.fn(async () => undefined),
      deleteImage: vi.fn(async (img: string) => {
        deletedImages.push(img);
      }),
      deleteVolume: vi.fn(async () => undefined),
      getConnection: vi.fn(() => undefined),
    };

    const { resources, stopReclaimTimer } = createJobRuntimeResources({
      orchestration: orchestration as never,
      snapshot: {
        images: {
          'nosana/job-runtime:test': {
            lastUsed: new Date('2020-01-01T00:00:00Z'),
            usage: 1,
            required: false,
          },
          'stale-unused:1': {
            lastUsed: new Date('2021-01-01T00:00:00Z'),
            usage: 1,
            required: false,
          },
        },
        volumes: {},
        marketImages: [],
        marketVolumes: [],
        minDiskSpaceGb: 1_000_000,
        protectedImages: ['nosana/job-runtime:test'],
      },
      hostDir,
      frpImage: 'frpc:1',
      resourceManagerImage: 'resource-manager:1',
      store: { updateOpStateError: vi.fn() },
      getActiveDefinition: () => undefined,
      getProject: () => undefined,
    });

    try {
      await resources.pullImage('alpine:3.20');
      expect(deletedImages).toEqual(['stale-unused:1']);
    } finally {
      stopReclaimTimer();
      await fs.rm(hostDir, { recursive: true, force: true });
    }
  });
});
