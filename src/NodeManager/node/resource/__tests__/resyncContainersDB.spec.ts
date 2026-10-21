import { describe, it, expect, vi, beforeEach } from 'vitest';

import { ResourceManager } from '../resourceManager.js';
import { NodeRepository } from '../../../repository/NodeRepository.js';
import { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import { ContainerResource } from '../../../db/index.js';

/**
 * The container half of the resource resync: leftover containers this node
 * started are removed so nothing keeps holding a volume the volume resync then
 * reclaims.
 */

function makeMocks() {
  const containers: Record<string, ContainerResource> = {};

  const repository = {
    getContainersResources: vi.fn(() => containers),
    untrackContainer: vi.fn((id: string) => {
      delete containers[id];
    }),
  } as unknown as NodeRepository;

  const containerOrchestration = {
    doesContainerExist: vi.fn(async () => true),
    stopAndDeleteContainer: vi.fn(async () => undefined),
    // Read by the ImageManager/VolumeManager the ResourceManager builds; unused here.
    listVolumes: vi.fn(async () => []),
    listImages: vi.fn(async () => []),
  } as unknown as ContainerOrchestrationInterface;

  return { containers, repository, containerOrchestration };
}

describe('resyncContainersDB', () => {
  let mocks: ReturnType<typeof makeMocks>;
  let manager: ResourceManager;

  beforeEach(() => {
    mocks = makeMocks();
    manager = new ResourceManager(
      mocks.containerOrchestration,
      mocks.repository,
    );
  });

  it('removes a tracked container that is still around and forgets it', async () => {
    mocks.containers['abc'] = { name: 'flow-1-0', createdAt: new Date() };

    await manager.resyncContainersDB();

    expect(mocks.containerOrchestration.stopAndDeleteContainer).toHaveBeenCalledWith('abc');
    expect(mocks.containers['abc']).toBeUndefined();
  });

  it('forgets a tracked container that is already gone without trying to remove it', async () => {
    mocks.containers['gone'] = { createdAt: new Date() };
    (mocks.containerOrchestration.doesContainerExist as ReturnType<typeof vi.fn>)
      .mockResolvedValue(false);

    await manager.resyncContainersDB();

    expect(mocks.containerOrchestration.stopAndDeleteContainer).not.toHaveBeenCalled();
    expect(mocks.containers['gone']).toBeUndefined();
  });

  it('keeps a container it could not remove tracked for the next resync', async () => {
    mocks.containers['stuck'] = { name: 'stuck', createdAt: new Date() };
    (mocks.containerOrchestration.stopAndDeleteContainer as ReturnType<typeof vi.fn>)
      .mockRejectedValue(new Error('device or resource busy'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await manager.resyncContainersDB();

    expect(mocks.repository.untrackContainer).not.toHaveBeenCalledWith('stuck');
    expect(mocks.containers['stuck']).toBeDefined();
  });

  it('leaves the sidecar of a job still running in it', async () => {
    const job = 'Job1111111111111111111111111111111111111111';
    mocks.containers['sidecar'] = { name: `job-runtime-${job}`, createdAt: new Date() };
    mocks.containers['other'] = { name: 'job-runtime-Job2222', createdAt: new Date() };
    mocks.containers['download'] = { createdAt: new Date() };

    await manager.resyncContainersDB(job);

    expect(Object.keys(mocks.containers)).toEqual(['sidecar']);
    expect(mocks.containerOrchestration.stopAndDeleteContainer).toHaveBeenCalledTimes(2);
  });

  it('works through every tracked container even when one is stuck', async () => {
    mocks.containers['stuck'] = { createdAt: new Date() };
    mocks.containers['ok'] = { createdAt: new Date() };
    (mocks.containerOrchestration.stopAndDeleteContainer as ReturnType<typeof vi.fn>)
      .mockImplementation(async (id: string) => {
        if (id === 'stuck') throw new Error('device or resource busy');
      });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await manager.resyncContainersDB();

    expect(mocks.containers['stuck']).toBeDefined();
    expect(mocks.containers['ok']).toBeUndefined();
  });
});
