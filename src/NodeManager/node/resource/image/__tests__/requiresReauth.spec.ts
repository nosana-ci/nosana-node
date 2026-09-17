import { describe, it, expect, vi } from 'vitest';

import { DockerAuth } from '@nosana/sdk';

import { ImageManager } from '../imageManager.js';
import { NodeRepository } from '../../../../repository/NodeRepository.js';
import { ContainerOrchestrationInterface } from '../../../../provider/containerOrchestration/interface.js';
import { ResourceHistory } from '../../../../db/index.js';

/**
 * A private image is cached like any other but its reuse is gated by project: a
 * job from a project that does not own the cached copy must re-authenticate
 * (the caller forces a pull), while the owning project, public images and
 * market-required images reuse the cache with no registry round-trip.
 */

const PROJECT_A = 'ProjectAAA111';
const PROJECT_B = 'ProjectBBB222';

function makeManager() {
  const images: Record<string, ResourceHistory> = {};

  const repository = {
    getImageResource: vi.fn((image: string) => images[image]),
    getImagesResources: vi.fn(() => images),
    updateImageResource: vi.fn(
      (image: string, fields: Partial<ResourceHistory>) => {
        images[image] = { ...images[image], ...fields } as ResourceHistory;
      },
    ),
  } as unknown as NodeRepository;

  const containerOrchestration = {
    hasImage: vi.fn(async () => true),
    pullImage: vi.fn(() => Promise.resolve()),
  } as unknown as ContainerOrchestrationInterface;

  const manager = new ImageManager(containerOrchestration, repository);

  return { manager, images };
}

describe('ImageManager.requiresReauth', () => {
  it('does not force a pull for an image the node has never recorded', () => {
    const { manager } = makeManager();

    expect(manager.requiresReauth('registry/unknown:latest', PROJECT_A)).toBe(
      false,
    );
  });

  it('does not force a pull for a public image', async () => {
    const { manager } = makeManager();

    await manager.setImage('registry/public:latest', false);

    expect(manager.requiresReauth('registry/public:latest', PROJECT_B)).toBe(
      false,
    );
  });

  it('lets the owning project reuse its private image without a pull', async () => {
    const { manager } = makeManager();

    await manager.setImage('registry/private:latest', true, PROJECT_A);

    expect(manager.requiresReauth('registry/private:latest', PROJECT_A)).toBe(
      false,
    );
  });

  it('forces a different project to re-authenticate a private image', async () => {
    const { manager } = makeManager();

    await manager.setImage('registry/private:latest', true, PROJECT_A);

    expect(manager.requiresReauth('registry/private:latest', PROJECT_B)).toBe(
      true,
    );
  });

  it('never forces a re-pull of a market-required image, shared by design', async () => {
    const { manager } = makeManager();

    // Registering a market image records it as required and shared.
    await manager.pullMarketRequiredImages([
      {
        name: 'registry/market-private:latest',
        auth: { username: 'u' } as unknown as DockerAuth,
      },
    ]);

    expect(
      manager.requiresReauth('registry/market-private:latest', PROJECT_B),
    ).toBe(false);
  });
});

describe('ImageManager.setImage', () => {
  it('records a public image as shared', async () => {
    const { manager, images } = makeManager();

    await manager.setImage('registry/public:latest', false);

    expect(images['registry/public:latest']).toMatchObject({ isPrivate: false });
    expect(images['registry/public:latest'].project).toBeUndefined();
  });

  it('records a private image as owned by its project', async () => {
    const { manager, images } = makeManager();

    await manager.setImage('registry/private:latest', true, PROJECT_A);

    expect(images['registry/private:latest']).toMatchObject({
      isPrivate: true,
      project: PROJECT_A,
    });
  });

  it('does not downgrade a private image when its owner reuses it without credentials', async () => {
    const { manager, images } = makeManager();

    await manager.setImage('registry/private:latest', true, PROJECT_A);
    // Owner runs again; the job carries no docker auth this time.
    await manager.setImage('registry/private:latest', false, undefined);

    expect(images['registry/private:latest']).toMatchObject({
      isPrivate: true,
      project: PROJECT_A,
    });
  });

  it('transfers ownership when a different project re-authenticates', async () => {
    const { manager, images } = makeManager();

    await manager.setImage('registry/private:latest', true, PROJECT_A);
    await manager.setImage('registry/private:latest', true, PROJECT_B);

    expect(images['registry/private:latest']).toMatchObject({
      isPrivate: true,
      project: PROJECT_B,
    });
  });
});
