import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ContainerOrchestrationInterface } from '../../../../provider/containerOrchestration/interface.js';
import type { NodeRepository } from '../../../../repository/NodeRepository.js';
import { repoTagsContainsImage } from '../../../../provider/containerOrchestration/docker/utils/repoTagsContainsImage.js';
import { ImageManager } from '../imageManager.js';

describe('market required images', () => {
  const orchestration = {
    hasImage: vi.fn<(image: string) => Promise<boolean>>(),
    pullImage: vi.fn(),
    deleteImage: vi.fn(),
  };
  const repository = {
    getImageResource: vi.fn(),
    updateImageResource: vi.fn(),
    getImagesResources: vi.fn(),
    deleteImageResource: vi.fn(),
  };
  let manager: ImageManager;

  beforeEach(() => {
    vi.resetAllMocks();
    // Exercise the same string helper that caused the startup crash.
    orchestration.hasImage.mockImplementation(async (image) =>
      repoTagsContainsImage(image, ['unrelated:latest']),
    );
    manager = new ImageManager(
      orchestration as unknown as ContainerOrchestrationInterface,
      repository as unknown as NodeRepository,
    );
  });

  it.each([
    { label: 'API image objects', image: { name: 'ubuntu:22.04' } },
    { label: 'legacy image strings', image: 'ubuntu:22.04' },
  ])('pulls and caches $label by name', async ({ image }) => {
    await manager.pullMarketRequiredImages([image]);

    expect(orchestration.hasImage).toHaveBeenCalledWith('ubuntu:22.04');
    expect(orchestration.pullImage).toHaveBeenCalledWith(
      'ubuntu:22.04',
      undefined,
    );
    expect(repository.getImageResource).toHaveBeenCalledWith('ubuntu:22.04');
    expect(repository.updateImageResource).toHaveBeenCalledWith(
      'ubuntu:22.04',
      {
        required: true,
        lastUsed: expect.any(Date),
        usage: 1,
        isPrivate: false,
      },
    );
  });

  it('forwards registry credentials separately without persisting them', async () => {
    const auth = {
      server: 'registry.example.com',
      username: 'test-user',
      password: 'test-password',
    };
    const name = 'registry.example.com/private/model:latest';

    await manager.pullMarketRequiredImages([{ name, ...auth }]);

    expect(orchestration.pullImage).toHaveBeenCalledWith(name, auth);
    expect(repository.updateImageResource).toHaveBeenCalledWith(name, {
      required: true,
      lastUsed: expect.any(Date),
      usage: 1,
      isPrivate: true,
    });
  });

  it('keeps cached required images during resync without pulling again', async () => {
    const name = 'ubuntu:22.04';
    const history = {
      required: false,
      lastUsed: new Date('2020-01-01'),
      usage: 3,
      isPrivate: true,
    };
    orchestration.hasImage.mockImplementation(async (image) =>
      repoTagsContainsImage(image, [name]),
    );
    repository.getImageResource.mockReturnValue(history);
    repository.getImagesResources.mockReturnValue({ [name]: history });

    await manager.pullMarketRequiredImages([{ name }]);
    await manager.resyncImagesDB();

    expect(orchestration.pullImage).not.toHaveBeenCalled();
    expect(orchestration.deleteImage).not.toHaveBeenCalled();
    expect(repository.deleteImageResource).not.toHaveBeenCalled();
  });

  it('rejects invalid names before any pulls without revealing credentials', async () => {
    const invalid = { name: '', password: 'test-secret-must-not-appear' };

    await expect(
      manager.pullMarketRequiredImages([{ name: 'ubuntu:22.04' }, invalid]),
    ).rejects.toThrow(
      'Invalid required image at index 1: expected a non-empty image name',
    );

    expect(orchestration.hasImage).not.toHaveBeenCalled();
    expect(orchestration.pullImage).not.toHaveBeenCalled();
    expect(repository.updateImageResource).not.toHaveBeenCalled();
  });
});
