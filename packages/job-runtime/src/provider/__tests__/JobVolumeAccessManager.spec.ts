import { describe, expect, it, vi } from 'vitest';

import {
  JobVolumeAccessError,
  JobVolumeAccessManager,
} from '../JobVolumeAccessManager.js';
import {
  CONTAINER_VOLUMES_ROOT,
  RclonePermanentMountError,
  RcloneShuttingDownError,
  RcloneStagingUnsupportedError,
  RcloneVolumeBusyError,
  RcloneVolumeConflictError,
  RcloneVolumeLimitError,
  RcloneVolumeNotFoundError,
} from '../rclone/rcloneConfig.js';

const VALID_REQUEST = {
  name: 'datasets',
  type: 's3',
  bucket: 'my-bucket/datasets',
  url: 'https://r2.example.com',
  IAM: {
    REGION: 'auto',
    ACCESS_KEY_ID: 'key-id',
    SECRET_ACCESS_KEY: 'secret-key',
  },
};

function createFixture(options: { allowPrivateEndpoints?: boolean } = {}) {
  const rcloneMounts = {
    mountVolume: vi.fn(async (spec) => ({
      volume: {
        name: spec.volumeName,
        type: 's3' as const,
        path: `${CONTAINER_VOLUMES_ROOT}/${spec.volumeName}`,
        readonly: spec.readonly === true,
        source: 'api' as const,
        mountedAt: '2026-12-17T10:00:00.000Z',
      },
      hostDataDir: `/host/volumes/${spec.volumeName}`,
      alreadyMounted: false,
    })),
    listMounts: vi.fn(async () => []),
    unmountVolume: vi.fn(async (name: string) => ({ name, flushed: true })),
  };
  const reportNodeError = vi.fn();
  const manager = new JobVolumeAccessManager(rcloneMounts, {
    allowPrivateEndpoints: options.allowPrivateEndpoints,
    reportNodeError,
  });
  return { rcloneMounts, reportNodeError, manager };
}

describe('JobVolumeAccessManager', () => {
  it('validates and mounts an S3 volume with source="api" and optional readonly', async () => {
    const { rcloneMounts, manager } = createFixture();

    const result = await manager.mount({ ...VALID_REQUEST, readonly: true });

    expect(manager.volumesRoot).toBe(CONTAINER_VOLUMES_ROOT);
    expect(result.alreadyMounted).toBe(false);
    expect(result.volume).toMatchObject({
      name: 'datasets',
      type: 's3',
      path: '/mnt/nosana/volumes/datasets',
      readonly: true,
      source: 'api',
    });
    expect(rcloneMounts.mountVolume).toHaveBeenCalledWith(
      expect.objectContaining({
        volumeName: 'datasets',
        remotePath: 'my-bucket/datasets',
        endpoint: 'https://r2.example.com',
        readonly: true,
      }),
      { source: 'api' },
    );
  });

  it.each([
    ['non-object body', 'invalid'],
    ['traversal name', { ...VALID_REQUEST, name: '../etc' }],
    ['bad chars in name', { ...VALID_REQUEST, name: 'bad/name' }],
    ['overlong name (>63 chars)', { ...VALID_REQUEST, name: 'a'.repeat(64) }],
    ['unsupported type', { ...VALID_REQUEST, type: 'local' }],
    ['non-boolean readonly', { ...VALID_REQUEST, readonly: 'yes' }],
    ['private endpoint blocked', { ...VALID_REQUEST, url: 'http://169.254.169.254' }],
  ])('rejects %s with 400', async (_label, body) => {
    const { rcloneMounts, manager } = createFixture();

    await expect(manager.mount(body)).rejects.toMatchObject({
      status: 400,
    });
    expect(rcloneMounts.mountVolume).not.toHaveBeenCalled();
  });

  it('allows private endpoints when configured', async () => {
    const { manager } = createFixture({ allowPrivateEndpoints: true });

    const result = await manager.mount({
      ...VALID_REQUEST,
      url: 'http://local-s3:9000',
    });

    expect(result.volume.name).toBe('datasets');
  });

  it('maps domain errors to HTTP statuses and forwards unmount force flag', async () => {
    const { rcloneMounts, manager } = createFixture();
    rcloneMounts.mountVolume
      .mockRejectedValueOnce(new RcloneVolumeConflictError('datasets'))
      .mockRejectedValueOnce(new RcloneVolumeLimitError(10))
      .mockRejectedValueOnce(new RclonePermanentMountError('access denied'))
      .mockRejectedValueOnce(new RcloneStagingUnsupportedError('TEE unsupported'))
      .mockRejectedValueOnce(new RcloneShuttingDownError());
    rcloneMounts.unmountVolume
      .mockRejectedValueOnce(new RcloneVolumeNotFoundError('missing'))
      .mockRejectedValueOnce(new RcloneVolumeBusyError('datasets', 2));

    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 409 });
    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 429 });
    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 422 });
    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 501 });
    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 409 });

    await expect(manager.unmount('missing')).rejects.toMatchObject({ status: 404 });
    await expect(manager.unmount('datasets')).rejects.toMatchObject({ status: 409 });
    await expect(manager.unmount('../bad')).rejects.toBeInstanceOf(JobVolumeAccessError);

    await manager.unmount('datasets', { force: true });
    expect(rcloneMounts.unmountVolume).toHaveBeenLastCalledWith('datasets', { force: true });
  });
});
