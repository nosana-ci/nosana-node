import { describe, expect, it, vi } from 'vitest';

import {
  CloudVolumeLimitError,
  LiveVolumeChangesUnsupportedError,
  type JobCloudVolumes,
} from '../cloudVolumes/JobCloudVolumes.js';
import type { OpVolumeTarget } from '../cloudVolumes/volumeAttachments.js';
import {
  JobVolumeAccessError,
  JobVolumeAccessManager,
} from '../JobVolumeAccessManager.js';
import {
  RclonePermanentMountError,
  RcloneShuttingDownError,
  RcloneVolumeConflictError,
  RcloneVolumeNotFoundError,
} from '../rclone/rcloneConfig.js';
import type { S3RcloneSpec } from '../rclone/rcloneVolumeSpec.js';
import { VolumeBindError, VolumeBindTargetError } from '../volumeBinds/ContainerVolumeBinds.js';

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
    { id: 'trainer', target: '/home/data', readonly: false },
    { id: 'evaluator', target: '/models/eval', readonly: true },
  ],
};

const OP_CONTEXT = {
  opVolumes: new Map([
    ['trainer', [{ name: 'cache', dest: '/cache', cloud: false }]],
    ['evaluator', []],
  ]),
};

function createFixture(options: { allowPrivateEndpoints?: boolean } = {}) {
  const volumes = {
    mountLive: vi.fn(async (spec: S3RcloneSpec, targets: readonly OpVolumeTarget[]) => ({
      volume: {
        name: spec.volumeName,
        type: 's3' as const,
        mountedAt: '2026-12-17T10:00:00.000Z',
        ops: targets.map(({ opId, target, readonly }) => ({ id: opId, target, readonly })),
      },
      alreadyMounted: false,
    })),
    unmountLive: vi.fn(async (name: string) => ({ name, flushed: true })),
    list: vi.fn<JobCloudVolumes['list']>(async () => []),
  };
  const reportNodeError = vi.fn();
  const manager = new JobVolumeAccessManager(volumes, {
    allowPrivateEndpoints: options.allowPrivateEndpoints,
    reportNodeError,
  });
  return { volumes, reportNodeError, manager };
}

describe('JobVolumeAccessManager', () => {
  it('validates an S3 volume and mounts it live where each op asks', async () => {
    const { volumes, manager } = createFixture();

    const result = await manager.mount(VALID_REQUEST, OP_CONTEXT);

    expect(result.alreadyMounted).toBe(false);
    expect(volumes.mountLive).toHaveBeenCalledWith(
      expect.objectContaining({
        volumeName: 'datasets',
        remotePath: 'my-bucket/datasets',
        endpoint: 'https://r2.example.com',
      }),
      [
        { opId: 'trainer', target: '/home/data', readonly: false },
        { opId: 'evaluator', target: '/models/eval', readonly: true },
      ],
    );
  });

  it.each([undefined, null, '', 'relative'])('rejects a missing or relative target: %s', async (target) => {
    const { volumes, manager } = createFixture();

    await expect(
      manager.mount({ name: 'datasets', volume: VALID_VOLUME, ops: [{ id: 'evaluator', target }] }, OP_CONTEXT),
    ).rejects.toMatchObject({ status: 400 });
    expect(volumes.mountLive).not.toHaveBeenCalled();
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
    ['unknown op id', { ...VALID_REQUEST, ops: [{ id: 'setup' }] }],
    ['relative target', { ...VALID_REQUEST, ops: [{ id: 'trainer', target: 'datasets' }] }],
    ['root target path', { ...VALID_REQUEST, ops: [{ id: 'trainer', target: '/' }] }],
    ['target under /proc', { ...VALID_REQUEST, ops: [{ id: 'trainer', target: '/proc/data' }] }],
    ['traversal target path', { ...VALID_REQUEST, ops: [{ id: 'trainer', target: '/a/../b' }] }],
    [
      'non-boolean op readonly',
      { ...VALID_REQUEST, ops: [{ id: 'trainer', readonly: 'yes' }] },
    ],
  ])('rejects %s with 400', async (_label, body) => {
    const { volumes, manager } = createFixture();

    await expect(manager.mount(body, OP_CONTEXT)).rejects.toMatchObject({ status: 400 });
    expect(volumes.mountLive).not.toHaveBeenCalled();
  });

  it('says why a target is refused', async () => {
    const { manager } = createFixture();

    await expect(
      manager.mount({ ...VALID_REQUEST, ops: [{ id: 'trainer', target: 'datasets' }] }, OP_CONTEXT),
    ).rejects.toMatchObject({
      message:
        'Invalid target for operation "trainer": A target must be an absolute path, such as /home/data.',
    });
  });

  it("refuses with 409 a target on, over or under another of the op's definition volumes", async () => {
    const { volumes, manager } = createFixture();

    for (const target of ['/cache', '/cache/sub']) {
      await expect(
        manager.mount({ ...VALID_REQUEST, ops: [{ id: 'trainer', target }] }, OP_CONTEXT),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining('already mounts volume "cache" at /cache'),
      });
    }
    expect(volumes.mountLive).not.toHaveBeenCalled();
  });

  it('treats only the definition\'s own mount of the cloud volume as the same volume', async () => {
    const { volumes, manager } = createFixture();
    const sameName = { ...VALID_REQUEST, name: 'cache', ops: [{ id: 'trainer', target: '/cache/sub' }] };

    await expect(manager.mount(sameName, OP_CONTEXT)).rejects.toMatchObject({ status: 409 });
    const cloudContext = { opVolumes: new Map([['trainer', [{ name: 'cache', dest: '/cache', cloud: true }]]]) };
    await manager.mount(sameName, cloudContext);
    expect(volumes.mountLive).toHaveBeenCalledTimes(1);
  });

  it('allows private endpoints when configured', async () => {
    const { manager } = createFixture({ allowPrivateEndpoints: true });

    const result = await manager.mount(
      { ...VALID_REQUEST, volume: { ...VALID_VOLUME, url: 'http://local-s3:9000' } },
      OP_CONTEXT,
    );

    expect(result.volume.name).toBe('datasets');
  });

  it('maps domain errors to HTTP statuses', async () => {
    const { volumes, manager } = createFixture();
    volumes.mountLive
      .mockRejectedValueOnce(new RcloneVolumeConflictError('datasets'))
      .mockRejectedValueOnce(new CloudVolumeLimitError(10))
      .mockRejectedValueOnce(new RclonePermanentMountError('access denied'))
      .mockRejectedValueOnce(new VolumeBindTargetError('/home/data is a file'))
      .mockRejectedValueOnce(new LiveVolumeChangesUnsupportedError())
      .mockRejectedValueOnce(new RcloneShuttingDownError())
      .mockRejectedValueOnce(new VolumeBindError('operation not permitted'));
    volumes.unmountLive
      .mockRejectedValueOnce(new RcloneVolumeNotFoundError('missing'))
      .mockRejectedValueOnce(new LiveVolumeChangesUnsupportedError());

    for (const status of [409, 429, 422, 422, 501, 409, 502]) {
      await expect(manager.mount(VALID_REQUEST, OP_CONTEXT)).rejects.toMatchObject({ status });
    }
    await expect(manager.unmount('missing')).rejects.toMatchObject({ status: 404 });
    await expect(manager.unmount('datasets')).rejects.toMatchObject({
      status: 501,
      message: 'This node cannot mount volumes into running containers',
    });
    await expect(manager.unmount('../bad')).rejects.toBeInstanceOf(JobVolumeAccessError);
    expect(volumes.unmountLive).toHaveBeenCalledTimes(2);
  });

  it('lists and unmounts through the cloud volumes', async () => {
    const { volumes, manager } = createFixture();

    await expect(manager.unmount('datasets')).resolves.toEqual({ name: 'datasets', flushed: true });
    await expect(manager.list()).resolves.toEqual([]);
    expect(volumes.unmountLive).toHaveBeenCalledWith('datasets');
  });
});
