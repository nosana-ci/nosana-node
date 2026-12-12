import { describe, expect, it, vi } from 'vitest';

import { JobVolumes, jobVolumeName } from '../JobVolumes.js';

function createFixture() {
  const created = new Set<string>();
  const orchestration = {
    hasVolume: vi.fn(async (name: string) => created.has(name)),
    createVolume: vi.fn(async (name?: string) => {
      if (name) created.add(name);
      return { Name: name ?? 'generated' } as never;
    }),
  };
  return { created, orchestration, jobVolumes: new JobVolumes(orchestration) };
}

describe('jobVolumeName', () => {
  it('prefixes the volume name with the job ID', () => {
    expect(jobVolumeName('job-1', 'model-cache')).toBe('job-1-model-cache');
  });
});

describe('JobVolumes', () => {
  it('creates a missing volume on first use and reuses it on subsequent calls', async () => {
    const { orchestration, jobVolumes } = createFixture();
    const controller = new AbortController();

    const first = await jobVolumes.ensure('job-1', 'model-cache', controller);
    const second = await jobVolumes.ensure('job-1', 'model-cache', controller);

    expect(first).toBe('job-1-model-cache');
    expect(second).toBe('job-1-model-cache');
    expect(orchestration.createVolume).toHaveBeenCalledTimes(1);
    expect(orchestration.createVolume).toHaveBeenCalledWith(
      'job-1-model-cache',
      controller,
    );
  });

  it('deduplicates concurrent creation for the same job and volume name', async () => {
    const { orchestration, jobVolumes } = createFixture();
    let releaseCreate!: () => void;
    orchestration.createVolume.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCreate = () => resolve({ Name: 'job-1-shared' } as never);
        }),
    );

    const p1 = jobVolumes.ensure('job-1', 'shared');
    const p2 = jobVolumes.ensure('job-1', 'shared');
    await vi.waitFor(() =>
      expect(orchestration.createVolume).toHaveBeenCalledTimes(1),
    );
    releaseCreate();

    const [n1, n2] = await Promise.all([p1, p2]);
    expect(n1).toBe('job-1-shared');
    expect(n2).toBe('job-1-shared');
    expect(orchestration.createVolume).toHaveBeenCalledTimes(1);
  });

  it('clears the in-flight entry on failure so a subsequent retry can succeed', async () => {
    const { orchestration, jobVolumes } = createFixture();
    orchestration.createVolume.mockRejectedValueOnce(new Error('daemon busy'));

    await expect(jobVolumes.ensure('job-1', 'shared')).rejects.toThrow(
      'daemon busy',
    );
    await expect(jobVolumes.ensure('job-1', 'shared')).resolves.toBe(
      'job-1-shared',
    );
    expect(orchestration.createVolume).toHaveBeenCalledTimes(2);
  });

  it('resolves mounts with rw default and explicit readonly mode', async () => {
    const { orchestration, jobVolumes } = createFixture();

    const mounts = await jobVolumes.resolveMounts('job-1', [
      { name: 'model-cache', dest: '/cache' },
      { name: 'model-cache', dest: '/models', readonly: true },
    ]);

    expect(orchestration.createVolume).toHaveBeenCalledTimes(1);
    expect(mounts).toEqual([
      { name: 'job-1-model-cache', dest: '/cache', readonly: false },
      { name: 'job-1-model-cache', dest: '/models', readonly: true },
    ]);
  });

  it('returns an empty list when no volumes are declared', async () => {
    const { orchestration, jobVolumes } = createFixture();

    expect(await jobVolumes.resolveMounts('job-1', undefined)).toEqual([]);
    expect(await jobVolumes.resolveMounts('job-1', [])).toEqual([]);
    expect(orchestration.hasVolume).not.toHaveBeenCalled();
    expect(orchestration.createVolume).not.toHaveBeenCalled();
  });
});
