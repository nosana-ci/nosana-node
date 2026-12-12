import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { FileResourceRecords } from '../FileResourceRecords.js';
import type { ResourceRecords, VolumeResource } from '../records.js';
import { SharedVolumeCache, createSharedVolumeKey } from '../SharedVolumeCache.js';

const PROJECT_A = 'ProjectAAA111';
const PROJECT_B = 'ProjectBBB222';

function makeMocks() {
  const volumes: Record<string, VolumeResource> = {};
  let nextId = 1;
  const existingDockerVolumes = new Set<string>();

  const repository: ResourceRecords = {
    getImageResource: vi.fn(),
    updateImageResource: vi.fn(),
    getVolumeResource: vi.fn((key: string) => volumes[key]),
    updateVolumeResource: vi.fn((key: string, fields: Partial<VolumeResource>) => {
      volumes[key] = { ...volumes[key], ...fields } as VolumeResource;
    }),
    deleteVolumeResource: vi.fn((key: string) => {
      delete volumes[key];
    }),
  };

  const orchestration = {
    createVolume: vi.fn(async () => {
      const name = `docker-vol-${nextId++}`;
      existingDockerVolumes.add(name);
      return { Name: name };
    }),
    hasVolume: vi.fn(async (name: string) => existingDockerVolumes.has(name)),
  } as unknown as ContainerOrchestrationInterface;

  const cache = new SharedVolumeCache(orchestration, repository);
  return { volumes, existingDockerVolumes, repository, orchestration, cache };
}

describe('createSharedVolumeKey', () => {
  it('scopes the key to the project when provided', () => {
    expect(createSharedVolumeKey('model-cache', PROJECT_A)).toBe(
      `volume::model-cache::${PROJECT_A}`,
    );
  });

  it('omits the project suffix when no project is provided', () => {
    expect(createSharedVolumeKey('model-cache')).toBe('volume::model-cache');
    expect(createSharedVolumeKey('model-cache', '')).toBe('volume::model-cache');
  });

  it('gives distinct keys for different projects using the same volume name', () => {
    expect(createSharedVolumeKey('cache', PROJECT_A)).not.toBe(
      createSharedVolumeKey('cache', PROJECT_B),
    );
  });
});

describe('SharedVolumeCache.getOrCreate', () => {
  let mocks: ReturnType<typeof makeMocks>;

  beforeEach(() => {
    mocks = makeMocks();
  });

  it('creates and records a Docker volume on first use', async () => {
    const volumeName = await mocks.cache.getOrCreate('model-cache', PROJECT_A);

    expect(volumeName).toBe('docker-vol-1');
    expect(mocks.orchestration.createVolume).toHaveBeenCalledTimes(1);
    expect(mocks.volumes[`volume::model-cache::${PROJECT_A}`]).toMatchObject({
      volume: 'docker-vol-1',
      required: false,
      usage: 1,
      pending: false,
      project: PROJECT_A,
    });
    expect(mocks.volumes[`volume::model-cache::${PROJECT_A}`].lastUsed).toBeInstanceOf(Date);
  });

  it('handles Podman createVolume responses using lowercase name', async () => {
    (mocks.orchestration.createVolume as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      name: 'podman-vol-1',
    });

    const volumeName = await mocks.cache.getOrCreate('cache', PROJECT_A);

    expect(volumeName).toBe('podman-vol-1');
    expect(mocks.volumes[`volume::cache::${PROJECT_A}`].volume).toBe('podman-vol-1');
  });

  it('reuses an existing cached volume and bumps usage and lastUsed', async () => {
    const first = await mocks.cache.getOrCreate('model-cache', PROJECT_A);
    const firstUsed = new Date(0);
    mocks.volumes[`volume::model-cache::${PROJECT_A}`].lastUsed = firstUsed;

    const second = await mocks.cache.getOrCreate('model-cache', PROJECT_A);

    expect(second).toBe(first);
    expect(mocks.orchestration.createVolume).toHaveBeenCalledTimes(1);
    expect(mocks.volumes[`volume::model-cache::${PROJECT_A}`]).toMatchObject({
      volume: first,
      usage: 2,
      pending: false,
      project: PROJECT_A,
    });
    expect(mocks.volumes[`volume::model-cache::${PROJECT_A}`].lastUsed.getTime()).toBeGreaterThan(
      firstUsed.getTime(),
    );
  });

  it('recreates the volume when a cached DB entry points to an externally deleted volume', async () => {
    const original = await mocks.cache.getOrCreate('model-cache', PROJECT_A);
    mocks.existingDockerVolumes.delete(original);

    const recreated = await mocks.cache.getOrCreate('model-cache', PROJECT_A);

    expect(recreated).toBe('docker-vol-2');
    expect(recreated).not.toBe(original);
    expect(mocks.repository.deleteVolumeResource).toHaveBeenCalledWith(
      `volume::model-cache::${PROJECT_A}`,
    );
    expect(mocks.volumes[`volume::model-cache::${PROJECT_A}`]).toMatchObject({
      volume: 'docker-vol-2',
      usage: 1,
      pending: false,
      project: PROJECT_A,
    });
  });

  it('deduplicates concurrent creation for the same volume name and project', async () => {
    let releaseCreate!: (value: { Name: string }) => void;
    (mocks.orchestration.createVolume as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise<{ Name: string }>((resolve) => {
          releaseCreate = resolve;
        }),
    );

    const firstPromise = mocks.cache.getOrCreate('model-cache', PROJECT_A);
    const secondPromise = mocks.cache.getOrCreate('model-cache', PROJECT_A);

    releaseCreate({ Name: 'single-shared-vol' });
    mocks.existingDockerVolumes.add('single-shared-vol');

    const [vol1, vol2] = await Promise.all([firstPromise, secondPromise]);

    expect(vol1).toBe('single-shared-vol');
    expect(vol2).toBe('single-shared-vol');
    expect(mocks.orchestration.createVolume).toHaveBeenCalledTimes(1);
  });

  it('clears the in-flight entry on failure so a subsequent retry succeeds', async () => {
    (mocks.orchestration.createVolume as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('daemon busy'),
    );

    await expect(mocks.cache.getOrCreate('model-cache', PROJECT_A)).rejects.toThrow(
      'daemon busy',
    );

    const volumeName = await mocks.cache.getOrCreate('model-cache', PROJECT_A);
    expect(volumeName).toBe('docker-vol-1');
  });

  it('isolates projects that use the same volume name', async () => {
    const volA = await mocks.cache.getOrCreate('model-cache', PROJECT_A);
    const volB = await mocks.cache.getOrCreate('model-cache', PROJECT_B);

    expect(volA).toBe('docker-vol-1');
    expect(volB).toBe('docker-vol-2');
    expect(volA).not.toBe(volB);
    expect(mocks.volumes[`volume::model-cache::${PROJECT_A}`].project).toBe(PROJECT_A);
    expect(mocks.volumes[`volume::model-cache::${PROJECT_B}`].project).toBe(PROJECT_B);
  });

  it('persists shared volume records across a sidecar restart via FileResourceRecords', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-vol-restart-'));
    try {
      const changesFile = path.join(dir, 'resources.json');
      const snapshot = { images: {}, volumes: {}, marketImages: [], marketVolumes: [] };

      const records1 = new FileResourceRecords(snapshot, changesFile);
      const cache1 = new SharedVolumeCache(mocks.orchestration, records1);
      const created = await cache1.getOrCreate('model-cache', PROJECT_A);

      // Simulate a restarted sidecar starting from the same seed snapshot and changes file.
      const records2 = new FileResourceRecords(snapshot, changesFile);
      const cache2 = new SharedVolumeCache(mocks.orchestration, records2);
      const resumed = await cache2.getOrCreate('model-cache', PROJECT_A);

      expect(resumed).toBe(created);
      expect(mocks.orchestration.createVolume).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
