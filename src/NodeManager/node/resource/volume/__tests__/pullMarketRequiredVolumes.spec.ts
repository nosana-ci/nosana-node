import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

import { RequiredResource } from '@nosana/sdk';

import { VolumeManager } from '../volumeManager.js';
import { NodeRepository } from '../../../../repository/NodeRepository.js';
import { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import { VolumeResource } from '../../../../db/index.js';

/**
 * The market's volumes, downloaded ahead of any job through the node's own
 * VolumeCache: an entry a crash left pending is synced rather than trusted, and
 * what is downloaded is recorded as required.
 */

const RESOURCE = {
  type: 'S3',
  buckets: [
    { url: 'https://pub-5bc.r2.dev/SD1.5', files: ['a.safetensors'] },
    { url: 'https://pub-5bc.r2.dev/SDXL', files: ['b.safetensors'] },
  ],
} as unknown as RequiredResource;
const RESOURCE_NAME =
  'https://pub-5bc.r2.dev/SD1.5-https://pub-5bc.r2.dev/SDXL';

function makeMocks() {
  const volumes: Record<string, VolumeResource> = {};
  const container = {
    id: 'container-1',
    logs: vi.fn(async (opts: { follow?: boolean }) =>
      opts.follow ? new EventEmitter() : Buffer.alloc(0),
    ),
    wait: vi.fn(async () => ({ StatusCode: 0 })),
  };

  const repository = {
    getVolumeResource: vi.fn((key: string) => volumes[key]),
    getVolumesResources: vi.fn(() => volumes),
    updateVolumeResource: vi.fn(
      (key: string, fields: Partial<VolumeResource>) => {
        volumes[key] = { ...volumes[key], ...fields } as VolumeResource;
      },
    ),
    deleteVolumeResource: vi.fn((key: string) => {
      delete volumes[key];
    }),
  } as unknown as NodeRepository;

  const containerOrchestration = {
    createVolume: vi.fn(async () => ({ Name: 'fresh-volume' })),
    deleteVolume: vi.fn(async () => {}),
    runContainer: vi.fn(async () => container),
    stopAndDeleteContainer: vi.fn(async () => {}),
    hasImage: vi.fn(async () => true),
    pullImage: vi.fn(async () => {}),
  } as unknown as ContainerOrchestrationInterface;

  return { volumes, repository, containerOrchestration };
}

describe('pullMarketRequiredVolumes', () => {
  let mocks: ReturnType<typeof makeMocks>;
  let manager: VolumeManager;

  beforeEach(() => {
    mocks = makeMocks();
    manager = new VolumeManager(mocks.containerOrchestration, mocks.repository);
  });

  it('re-syncs a pending entry rather than trusting it', async () => {
    mocks.volumes[RESOURCE_NAME] = {
      volume: 'half-downloaded',
      pending: true,
      required: true,
      lastUsed: new Date(),
      usage: 0,
    };

    await manager.pullMarketRequiredVolumes([RESOURCE]);

    expect(mocks.containerOrchestration.runContainer).toHaveBeenCalled();
    expect(mocks.volumes[RESOURCE_NAME]).toMatchObject({ pending: false });
  });

  it('skips a completed entry', async () => {
    mocks.volumes[RESOURCE_NAME] = {
      volume: 'complete',
      pending: false,
      required: true,
      lastUsed: new Date(),
      usage: 1,
    };

    await manager.pullMarketRequiredVolumes([RESOURCE]);

    expect(mocks.containerOrchestration.runContainer).not.toHaveBeenCalled();
  });

  it('records what it downloads as required, so it is never expired', async () => {
    await manager.pullMarketRequiredVolumes([RESOURCE]);

    expect(manager.marketVolumeKeys).toEqual([RESOURCE_NAME]);
    expect(mocks.volumes[RESOURCE_NAME]).toMatchObject({
      volume: 'fresh-volume',
      required: true,
      pending: false,
    });
  });
});
