import { describe, expect, it, vi } from 'vitest';

import { createResourceName } from '../helpers/createResourceName.js';
import { createJobResources } from '../jobResources.js';
import { ResourceDownloadError } from '../VolumeCache.js';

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
  const sharedVolumes = {
    getOrCreate: vi.fn().mockResolvedValue('shared-docker-vol'),
  };
  const store = { updateOpStateError: vi.fn() };
  const resources = createJobResources(
    orchestration as any,
    images as any,
    volumes as any,
    store,
    sharedVolumes as any,
  );
  return { orchestration, images, volumes, sharedVolumes, store, resources };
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

  it('resolves shared volumes with rw/ro modes without pulling resourceManagerImage', async () => {
    const { orchestration, sharedVolumes, resources } = fixture();
    sharedVolumes.getOrCreate
      .mockResolvedValueOnce('vol-a')
      .mockResolvedValueOnce('vol-b');
    const controller = new AbortController();

    const mounts = await resources.getSharedVolumes(
      [
        { name: 'model-cache', dest: '/cache' },
        { name: 'dataset', dest: '/data', readonly: true },
      ],
      controller,
      'p1',
    );

    expect(orchestration.pullImage).not.toHaveBeenCalled();
    expect(sharedVolumes.getOrCreate).toHaveBeenNthCalledWith(
      1,
      'model-cache',
      'p1',
      controller,
    );
    expect(sharedVolumes.getOrCreate).toHaveBeenNthCalledWith(
      2,
      'dataset',
      'p1',
      controller,
    );
    expect(mounts).toEqual([
      { name: 'vol-a', dest: '/cache', readonly: false },
      { name: 'vol-b', dest: '/data', readonly: true },
    ]);
  });

  it('ensures a single named shared volume without pulling resourceManagerImage', async () => {
    const { orchestration, sharedVolumes, resources } = fixture();
    sharedVolumes.getOrCreate.mockResolvedValueOnce('vol-cache');
    const controller = new AbortController();

    const volumeName = await resources.ensureSharedVolume('model-cache', controller, 'p1');

    expect(orchestration.pullImage).not.toHaveBeenCalled();
    expect(sharedVolumes.getOrCreate).toHaveBeenCalledWith('model-cache', 'p1', controller);
    expect(volumeName).toBe('vol-cache');
  });
});
