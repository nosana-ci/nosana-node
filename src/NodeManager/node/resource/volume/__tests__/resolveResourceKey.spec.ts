import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Resource } from '@nosana/sdk/dist/types/resources.js';

import { VolumeManager } from '../volumeManager.js';
import { NodeRepository } from '../../../../repository/NodeRepository.js';
import { ContainerOrchestrationInterface } from '../../../../provider/containerOrchestration/interface.js';
import { VolumeResource } from '../../../../db/index.js';

/**
 * Locking a writable resource to the project that first wrote to it: the shared
 * copy is claimed in place (no re-download) and moved to a project key, freeing
 * the shared key for the next project's clean pull.
 */

const RESOURCE = {
  type: 'S3',
  url: 'https://pub-5bc.r2.dev/model',
} as unknown as Resource;
const SHARED_KEY = 'https://pub-5bc.r2.dev/model';
const PROJECT_A = 'ProjectAAA111';
const PROJECT_B = 'ProjectBBB222';
const claimedKey = (project: string) => `${SHARED_KEY}::${project}`;

function makeManager() {
  const volumes: Record<string, VolumeResource> = {};

  const repository = {
    getVolumeResource: vi.fn((key: string) => volumes[key]),
    updateVolumeResource: vi.fn(
      (key: string, fields: Partial<VolumeResource>) => {
        volumes[key] = { ...volumes[key], ...fields } as VolumeResource;
      },
    ),
    deleteVolumeResource: vi.fn((key: string) => {
      delete volumes[key];
    }),
  } as unknown as NodeRepository;

  const manager = new VolumeManager(
    {} as ContainerOrchestrationInterface,
    repository,
  );

  return { manager, volumes };
}

/** A completed, unclaimed shared entry, as a read-only download leaves it. */
const sharedEntry = (volume: string): VolumeResource =>
  ({
    volume,
    required: false,
    lastUsed: new Date(),
    usage: 1,
    pending: false,
  } as VolumeResource);

describe('resolveResourceKey', () => {
  let manager: VolumeManager;
  let volumes: Record<string, VolumeResource>;

  beforeEach(() => {
    ({ manager, volumes } = makeManager());
  });

  it('leaves a read-only resource on the shared key, untouched', () => {
    volumes[SHARED_KEY] = sharedEntry('vol-shared');

    const key = manager.resolveResourceKey(RESOURCE, PROJECT_A, false);

    expect(key).toBe(SHARED_KEY);
    expect(volumes[SHARED_KEY].project).toBeUndefined();
    expect(volumes[claimedKey(PROJECT_A)]).toBeUndefined();
  });

  it('stays on the shared key when there is no project to lock to', () => {
    volumes[SHARED_KEY] = sharedEntry('vol-shared');

    expect(manager.resolveResourceKey(RESOURCE, undefined, true)).toBe(
      SHARED_KEY,
    );
  });

  it('claims an existing shared volume in place, without re-downloading', () => {
    volumes[SHARED_KEY] = sharedEntry('vol-shared');

    const key = manager.resolveResourceKey(RESOURCE, PROJECT_A, true);

    expect(key).toBe(claimedKey(PROJECT_A));
    // Same Docker volume, now tagged and moved to the project key.
    expect(volumes[claimedKey(PROJECT_A)]).toMatchObject({
      volume: 'vol-shared',
      project: PROJECT_A,
    });
    // Shared key is freed so the next project downloads a clean copy of its own.
    expect(volumes[SHARED_KEY]).toBeUndefined();
  });

  it('reuses its own claimed volume on a later job, writes and all', () => {
    volumes[claimedKey(PROJECT_A)] = {
      ...sharedEntry('vol-a'),
      project: PROJECT_A,
    };

    const key = manager.resolveResourceKey(RESOURCE, PROJECT_A, true);

    expect(key).toBe(claimedKey(PROJECT_A));
    expect(volumes[claimedKey(PROJECT_A)].volume).toBe('vol-a');
  });

  it('gives a different project its own key, leaving the first claim alone', () => {
    volumes[claimedKey(PROJECT_A)] = {
      ...sharedEntry('vol-a'),
      project: PROJECT_A,
    };

    const key = manager.resolveResourceKey(RESOURCE, PROJECT_B, true);

    // Points at a fresh key with no volume yet, so createRemoteVolume pulls clean.
    expect(key).toBe(claimedKey(PROJECT_B));
    expect(volumes[claimedKey(PROJECT_B)]).toBeUndefined();
    // The first project's claim is untouched.
    expect(volumes[claimedKey(PROJECT_A)].volume).toBe('vol-a');
  });

  it('returns the project key when nothing is cached yet', () => {
    const key = manager.resolveResourceKey(RESOURCE, PROJECT_A, true);

    expect(key).toBe(claimedKey(PROJECT_A));
    expect(volumes[claimedKey(PROJECT_A)]).toBeUndefined();
  });
});
