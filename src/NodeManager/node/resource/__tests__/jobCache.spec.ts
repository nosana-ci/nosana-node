import { describe, it, expect, vi, beforeEach } from 'vitest';

import { ResourceManager } from '../resourceManager.js';

/**
 * A job's sidecar works on a copy of the node's cache records: the node hands
 * it a snapshot, leaves the cache alone while it runs, and writes back what it
 * changed once it is over.
 */

const OLD = new Date(0);

function makeSubject() {
  const images: Record<string, any> = {
    ubuntu: { lastUsed: OLD, usage: 1, required: false },
  };
  const volumes: Record<string, any> = {
    'hf:org/model': { volume: 'v1', lastUsed: OLD, usage: 1, required: false },
  };
  const repository = {
    getImagesResources: vi.fn(() => images),
    getVolumesResources: vi.fn(() => volumes),
    getImageResource: vi.fn((k: string) => images[k]),
    updateImageResource: vi.fn((k: string, f: any) => (images[k] = { ...images[k], ...f })),
    deleteImageResource: vi.fn((k: string) => delete images[k]),
    updateVolumeResource: vi.fn((k: string, f: any) => (volumes[k] = { ...volumes[k], ...f })),
    deleteVolumeResource: vi.fn((k: string) => delete volumes[k]),
    getContainersResources: vi.fn(() => ({})),
  };
  const orchestration = {
    hasImage: vi.fn(async () => true),
    deleteImage: vi.fn(async () => undefined),
    listVolumes: vi.fn(async () => [{ Name: 'v1' }]),
    deleteVolume: vi.fn(async () => undefined),
  };
  const manager = new ResourceManager(orchestration as any, repository as any);
  return { images, volumes, repository, orchestration, manager };
}

describe('the job cache handoff', () => {
  let subject: ReturnType<typeof makeSubject>;

  beforeEach(() => {
    subject = makeSubject();
  });

  it('hands a job the node’s records', () => {
    expect(subject.manager.jobCacheSnapshot()).toEqual({
      images: subject.images,
      volumes: subject.volumes,
      marketImages: [],
      marketVolumes: [],
    });
  });

  it('writes back what a job changed, stamped as used at its end', () => {
    const before = Date.now();

    subject.manager.applyJobCacheChanges({
      version: 1,
      images: { 'pytorch:2': { lastUsed: OLD, usage: 1, required: false, project: 'p' } },
      volumes: {
        's3:new': { volume: 'v2', lastUsed: OLD, usage: 1, required: false },
        'hf:org/model': null,
      },
    });

    expect(subject.images['pytorch:2'].project).toBe('p');
    expect(subject.images['pytorch:2'].lastUsed.getTime()).toBeGreaterThanOrEqual(before);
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
});
