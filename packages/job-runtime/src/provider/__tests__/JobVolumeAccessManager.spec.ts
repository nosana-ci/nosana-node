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
  RcloneVolumeConflictError,
  RcloneVolumeLimitError,
  RcloneVolumeNotFoundError,
} from '../rclone/rcloneConfig.js';
import { opStagingDirKey } from '../rclone/rcloneOpTargets.js';

const VALID_VOLUME = {
  type: 's3',
  bucket: 'my-bucket/datasets',
  url: 'https://r2.example.com',
  IAM: {
    REGION: 'auto',
    ACCESS_KEY_ID: 'key-id',
    SECRET_ACCESS_KEY: 'secret-key',
  },
};

const VALID_REQUEST = {
  name: 'datasets',
  volume: VALID_VOLUME,
  ops: [
    { id: 'trainer', target: 'datasets', readonly: false },
    { id: 'evaluator', target: 'models/eval', readonly: true },
  ],
};

function createFixture(options: { allowPrivateEndpoints?: boolean } = {}) {
  const rcloneMounts = {
    mountVolume: vi.fn(async (spec) => ({
      volume: {
        name: spec.volumeName,
        type: 's3' as const,
        mountedAt: '2026-12-17T10:00:00.000Z',
        ops: (spec.ops ?? []).map((op: { id: string; target: string; readonly: boolean }) => ({
          id: op.id,
          target: op.target,
          path: `${CONTAINER_VOLUMES_ROOT}/${op.target}`,
          readonly: op.readonly,
        })),
      },
      hostDataDir: `/host/rclone/a12345678901/mnt/data`,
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
  it('validates and mounts an S3 volume with per-op targets and mixed rw/ro permissions', async () => {
    const { rcloneMounts, manager } = createFixture();

    const result = await manager.mount(VALID_REQUEST, {
      validOpIds: new Set(['trainer', 'evaluator']),
    });

    expect(result.alreadyMounted).toBe(false);
    expect(result.volume).toMatchObject({
      name: 'datasets',
      type: 's3',
      ops: [
        {
          id: 'evaluator',
          target: 'models/eval',
          path: '/mnt/nosana/volumes/models/eval',
          readonly: true,
        },
        {
          id: 'trainer',
          target: 'datasets',
          path: '/mnt/nosana/volumes/datasets',
          readonly: false,
        },
      ],
    });
    expect(rcloneMounts.mountVolume).toHaveBeenCalledWith(
      expect.objectContaining({
        volumeName: 'datasets',
        remotePath: 'my-bucket/datasets',
        endpoint: 'https://r2.example.com',
        ops: [
          {
            id: 'evaluator',
            target: 'models/eval',
            opDirKey: opStagingDirKey('evaluator'),
            readonly: true,
          },
          {
            id: 'trainer',
            target: 'datasets',
            opDirKey: opStagingDirKey('trainer'),
            readonly: false,
          },
        ],
      }),
      { source: 'api' },
    );
    expect(rcloneMounts.mountVolume.mock.calls[0]?.[0]?.readonly).toBeUndefined();
  });

  it('defaults target to volume name and sets rclone readonly when every op is readonly', async () => {
    const { rcloneMounts, manager } = createFixture();

    await manager.mount({
      name: 'datasets',
      volume: VALID_VOLUME,
      ops: [{ id: 'evaluator', readonly: true }],
    });

    expect(rcloneMounts.mountVolume).toHaveBeenCalledWith(
      expect.objectContaining({
        readonly: true,
        ops: [
          {
            id: 'evaluator',
            target: 'datasets',
            opDirKey: opStagingDirKey('evaluator'),
            readonly: true,
          },
        ],
      }),
      { source: 'api' },
    );
  });

  it.each([
    ['non-object body', 'invalid'],
    ['traversal name', { ...VALID_REQUEST, name: '../etc' }],
    ['bad chars in name', { ...VALID_REQUEST, name: 'bad/name' }],
    ['overlong name (>63 chars)', { ...VALID_REQUEST, name: 'a'.repeat(64) }],
    ['missing volume object', { name: 'datasets', ops: VALID_REQUEST.ops }],
    ['unsupported volume type', { ...VALID_REQUEST, volume: { type: 'local' } }],
    [
      'private endpoint blocked',
      { ...VALID_REQUEST, volume: { ...VALID_VOLUME, url: 'http://169.254.169.254' } },
    ],
    ['missing ops', { name: 'datasets', volume: VALID_VOLUME }],
    ['empty ops', { ...VALID_REQUEST, ops: [] }],
    ['duplicate op id', { ...VALID_REQUEST, ops: [{ id: 'trainer' }, { id: 'trainer' }] }],
    ['empty op id', { ...VALID_REQUEST, ops: [{ id: '' }] }],
    ['absolute target path', { ...VALID_REQUEST, ops: [{ id: 'trainer', target: '/data' }] }],
    ['traversal target path', { ...VALID_REQUEST, ops: [{ id: 'trainer', target: 'a/../b' }] }],
    [
      'non-boolean op readonly',
      { ...VALID_REQUEST, ops: [{ id: 'trainer', readonly: 'yes' }] },
    ],
  ])('rejects %s with 400', async (_label, body) => {
    const { rcloneMounts, manager } = createFixture();

    await expect(manager.mount(body)).rejects.toMatchObject({
      status: 400,
    });
    expect(rcloneMounts.mountVolume).not.toHaveBeenCalled();
  });

  it('rejects unknown operation IDs and ops whose staging mount was skipped', async () => {
    const { rcloneMounts, manager } = createFixture();

    await expect(
      manager.mount(VALID_REQUEST, { validOpIds: new Set(['trainer']) }),
    ).rejects.toMatchObject({ status: 400, message: 'Unknown operation "evaluator"' });
    await expect(
      manager.mount(VALID_REQUEST, {
        validOpIds: new Set(['trainer']),
        stagingSkippedOpIds: new Set(['evaluator']),
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('explicitly mounts "/mnt/nosana/volumes"'),
    });
    expect(rcloneMounts.mountVolume).not.toHaveBeenCalled();
  });

  it('allows private endpoints when configured', async () => {
    const { manager } = createFixture({ allowPrivateEndpoints: true });

    const result = await manager.mount({
      ...VALID_REQUEST,
      volume: { ...VALID_VOLUME, url: 'http://local-s3:9000' },
    });

    expect(result.volume.name).toBe('datasets');
  });

  it('maps domain errors to HTTP statuses', async () => {
    const { rcloneMounts, manager } = createFixture();
    rcloneMounts.mountVolume
      .mockRejectedValueOnce(new RcloneVolumeConflictError('datasets'))
      .mockRejectedValueOnce(new RcloneVolumeLimitError(10))
      .mockRejectedValueOnce(new RclonePermanentMountError('access denied'))
      .mockRejectedValueOnce(new RcloneStagingUnsupportedError('TEE unsupported'))
      .mockRejectedValueOnce(new RcloneShuttingDownError());
    rcloneMounts.unmountVolume.mockRejectedValueOnce(new RcloneVolumeNotFoundError('missing'));

    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 409 });
    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 429 });
    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 422 });
    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 501 });
    await expect(manager.mount(VALID_REQUEST)).rejects.toMatchObject({ status: 409 });

    await expect(manager.unmount('missing')).rejects.toMatchObject({ status: 404 });
    await expect(manager.unmount('../bad')).rejects.toBeInstanceOf(JobVolumeAccessError);
  });
});
