import { describe, expect, it, vi } from 'vitest';

import { JobVolumes, jobVolumeName } from '../JobVolumes.js';
import { CONTAINER_VOLUMES_ROOT } from '../rclone/rcloneConfig.js';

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

  it('mounts cloud-backed volumes via rcloneMounts with rslave propagation and per-op readonly', async () => {
    const { orchestration } = createFixture();
    const rcloneMounts = {
      ensureMount: vi.fn(async () => '/host/rclone/abc/mnt/data'),
      unmountAll: vi.fn(async () => ({ errors: [] })),
    };
    const jobVolumes = new JobVolumes(orchestration, rcloneMounts, {
      allowPrivateEndpoints: true,
    });
    const definition = {
      version: '0.1',
      type: 'container',
      volumes: {
        workspace: {
          type: 's3',
          bucket: 'my-bucket/demo',
          url: 'http://local-s3:9000',
          IAM: { REGION: 'us-east-1', ACCESS_KEY_ID: 'k', SECRET_ACCESS_KEY: 's' },
        },
      },
      ops: [],
    } as never;

    const mounts = await jobVolumes.resolveMounts(
      'job-1',
      [
        { name: 'workspace', dest: '/workspace' },
        { name: 'workspace', dest: '/ro', readonly: true },
        { name: 'scratch', dest: '/tmp/scratch' },
      ],
      undefined,
      definition,
    );

    expect(rcloneMounts.ensureMount).toHaveBeenCalledTimes(2);
    expect(orchestration.createVolume).toHaveBeenCalledTimes(1);
    expect(mounts).toEqual([
      {
        type: 'bind',
        name: '/host/rclone/abc/mnt/data',
        dest: '/workspace',
        readonly: false,
        propagation: 'rslave',
      },
      {
        type: 'bind',
        name: '/host/rclone/abc/mnt/data',
        dest: '/ro',
        readonly: true,
        propagation: 'rslave',
      },
      {
        name: 'job-1-scratch',
        dest: '/tmp/scratch',
        readonly: false,
      },
    ]);
  });

  it('throws OperationError and reports raw config error instead of falling back to a local volume when an S3 volume config is blocked or invalid', async () => {
    const { orchestration } = createFixture();
    const rcloneMounts = {
      ensureMount: vi.fn(async () => '/host/rclone/abc/mnt/data'),
      unmountAll: vi.fn(async () => ({ errors: [] })),
    };
    const reportNodeError = vi.fn();
    const jobVolumes = new JobVolumes(orchestration, rcloneMounts, { reportNodeError });
    const definition = {
      version: '0.1',
      type: 'container',
      volumes: {
        workspace: {
          type: 's3',
          bucket: 'my-bucket',
          url: 'http://169.254.169.254',
          IAM: { REGION: 'us-east-1', ACCESS_KEY_ID: 'k', SECRET_ACCESS_KEY: 's' },
        },
      },
      ops: [],
    } as never;

    await expect(
      jobVolumes.resolveMounts(
        'job-1',
        [{ name: 'workspace', dest: '/workspace' }],
        undefined,
        definition,
      ),
    ).rejects.toThrow(/invalid or disallowed S3 configuration/);
    expect(orchestration.createVolume).not.toHaveBeenCalled();
    expect(reportNodeError).toHaveBeenCalledWith(
      expect.objectContaining({
        error_type: 'cloudVolumeConfig',
        error_name: 'InvalidCloudVolumeConfig',
      }),
    );
  });

  it('returns an ro,rslave staging mount at /mnt/nosana/volumes when the cloud driver supports staging', async () => {
    const { orchestration } = createFixture();
    const rcloneMounts = {
      ensureStagingRoot: vi.fn(async () => '/host/jobs/job-1/volumes'),
      ensureMount: vi.fn(async () => '/host/jobs/job-1/volumes/workspace'),
      unmountAll: vi.fn(async () => ({ errors: [] })),
    };
    const jobVolumes = new JobVolumes(orchestration, rcloneMounts);

    expect(await jobVolumes.resolveStagingMount([], { opId: 'trainer' })).toEqual({
      type: 'bind',
      name: '/host/jobs/job-1/volumes',
      dest: CONTAINER_VOLUMES_ROOT,
      readonly: true,
      propagation: 'rslave',
    });

    expect(
      await jobVolumes.resolveStagingMount(
        [{ name: 'custom', dest: `${CONTAINER_VOLUMES_ROOT}/` }],
        { opId: 'trainer' },
      ),
    ).toBeUndefined();
    expect(
      await jobVolumes.resolveStagingMount(
        [{ name: 'nested', dest: `${CONTAINER_VOLUMES_ROOT}/subpath` }],
        { opId: 'trainer' },
      ),
    ).toBeUndefined();
    expect(await jobVolumes.resolveStagingMount()).toBeUndefined();
    expect(rcloneMounts.ensureStagingRoot).toHaveBeenCalledTimes(1);

    rcloneMounts.ensureStagingRoot.mockResolvedValueOnce(undefined as never);
    expect(await jobVolumes.resolveStagingMount([], { opId: 'trainer' })).toBeUndefined();
  });
});
