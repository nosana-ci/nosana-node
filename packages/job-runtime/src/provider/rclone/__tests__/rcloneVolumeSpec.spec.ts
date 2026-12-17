import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import { checkJobDefinition } from '../../../runtime/checkJobDefinition.js';
import { parseRcloneSizeBytes } from '../rcloneConfig.js';
import { buildRcloneMountCmd } from '../rcloneMountCommand.js';
import {
  buildRcloneEnv,
  getLocalDeclaredVolumeNames,
  isCloudVolume,
  isValidVolumeName,
  parseS3VolumeSpec,
  rcloneMountId,
  rcloneVolumeId,
} from '../rcloneVolumeSpec.js';

const IAM = {
  REGION: 'us-east-1',
  ACCESS_KEY_ID: 'key-id',
  SECRET_ACCESS_KEY: 'secret-key',
};

describe('parseS3VolumeSpec', () => {
  it('parses custom S3-compatible endpoint with bucket and optional prefix', () => {
    expect(
      parseS3VolumeSpec('models', {
        type: 's3',
        bucket: 'my-bucket/models',
        url: 'https://pipe.network/s3/',
        IAM,
      }),
    ).toEqual({
      volumeName: 'models',
      remotePath: 'my-bucket/models',
      region: 'us-east-1',
      accessKeyId: 'key-id',
      secretAccessKey: 'secret-key',
      endpoint: 'https://pipe.network/s3',
      forcePathStyle: true,
    });
  });

  it('parses standard s3:// URL and bucket-only AWS specs', () => {
    expect(
      parseS3VolumeSpec('data', { type: 's3', url: 's3://my-bucket/prefix/', IAM }),
    ).toEqual({
      volumeName: 'data',
      remotePath: 'my-bucket/prefix',
      region: 'us-east-1',
      accessKeyId: 'key-id',
      secretAccessKey: 'secret-key',
      forcePathStyle: false,
    });

    expect(parseS3VolumeSpec('data', { type: 's3', bucket: 'my-bucket', IAM })).toEqual({
      volumeName: 'data',
      remotePath: 'my-bucket',
      region: 'us-east-1',
      accessKeyId: 'key-id',
      secretAccessKey: 'secret-key',
      forcePathStyle: false,
    });
  });

  it('rejects unsupported types, missing credentials, ambiguous bucket+s3://, path traversal, empty region, or blocked private URLs', () => {
    expect(parseS3VolumeSpec('v', { type: 'nfs', bucket: 'b', IAM })).toBeUndefined();
    expect(parseS3VolumeSpec('v', { type: 's3', bucket: 'b' })).toBeUndefined();
    expect(parseS3VolumeSpec('v', { type: 's3', IAM })).toBeUndefined();
    expect(parseS3VolumeSpec('v', { type: 's3', bucket: 'b', url: 's3://other', IAM })).toBeUndefined();
    expect(parseS3VolumeSpec('v', { type: 's3', bucket: '', url: 's3://other', IAM })).toBeUndefined();
    expect(parseS3VolumeSpec('v', { type: 's3', bucket: 'b/../other', IAM })).toBeUndefined();
    expect(parseS3VolumeSpec('v', { type: 's3', bucket: 'b', url: 'https://', IAM })).toBeUndefined();
    expect(
      parseS3VolumeSpec('v', { type: 's3', bucket: 'b', url: 'http://169.254.169.254', IAM }),
    ).toBeUndefined();
    expect(
      parseS3VolumeSpec('v', {
        type: 's3',
        bucket: 'b',
        IAM: { REGION: '', ACCESS_KEY_ID: 'k', SECRET_ACCESS_KEY: 's' },
      }),
    ).toBeUndefined();
    expect(
      parseS3VolumeSpec('v', {
        type: 's3',
        bucket: 'b',
        IAM: { REGION: 'us-east-1', ACCESS_KEY_ID: '', SECRET_ACCESS_KEY: 's' },
      }),
    ).toBeUndefined();
  });
});

describe('checkJobDefinition with top-level cloud volumes', () => {
  const baseOp = {
    id: 'writer',
    type: 'container/run',
    args: {
      image: 'alpine:3.20',
      volumes: [{ name: 'workspace', dest: '/workspace', readonly: false }],
    },
  };

  it('accepts mixed top-level local and S3 volumes via @nosana/kit schema and distinguishes them', () => {
    const result = checkJobDefinition({
      version: '0.1',
      type: 'container',
      volumes: {
        cache: { type: 'local' },
        workspace: {
          type: 's3',
          bucket: 'my-bucket/demo',
          url: 'http://local-s3:9000',
          IAM,
        },
      },
      ops: [baseOp],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.definition.volumes?.cache).toEqual({ type: 'local' });
    expect(result.definition.volumes?.workspace?.type).toBe('s3');
    expect(isCloudVolume(result.definition, 'workspace')).toBe(true);
    expect(isCloudVolume(result.definition, 'cache')).toBe(false);
    expect(getLocalDeclaredVolumeNames(result.definition)).toEqual(['cache']);
  });

  it('rejects invalid cloud volume names, definitions, or non-boolean readonly', () => {
    expect(
      checkJobDefinition({
        version: '0.1',
        type: 'container',
        volumes: { 'bad:name': { type: 's3', bucket: 'b', IAM } },
        ops: [baseOp],
      }).ok,
    ).toBe(false);

    expect(
      checkJobDefinition({
        version: '0.1',
        type: 'container',
        volumes: { workspace: { type: 's3', bucket: 'b' } },
        ops: [baseOp],
      }).ok,
    ).toBe(false);

    expect(
      checkJobDefinition({
        version: '0.1',
        type: 'container',
        ops: [
          {
            id: 'writer',
            type: 'container/run',
            args: {
              image: 'alpine:3.20',
              volumes: [{ name: 'workspace', dest: '/workspace', readonly: 'yes' }],
            },
          },
        ],
      }).ok,
    ).toBe(false);

    expect(
      checkJobDefinition({
        version: '0.1',
        type: 'container',
        volumes: { workspace: { type: 's3', bucket: 'my-bucket', IAM } },
        ops: [{ id: 'cv', type: 'container/create-volume', args: { name: 'workspace' } }],
      }).ok,
    ).toBe(false);
  });
});

describe('rcloneMountId, buildRcloneEnv, and buildRcloneMountCmd', () => {
  it('produces stable 12-char ids and distinguishes prefixes and credentials', () => {
    const base = {
      volumeName: 'workspace',
      remotePath: 'bucket/a',
      region: 'auto',
      accessKeyId: 'k1',
      secretAccessKey: 's1',
      endpoint: 'https://r2.example.com',
      forcePathStyle: true,
    };

    expect(rcloneMountId(base)).toMatch(/^[a-f0-9]{12}$/);
    expect(rcloneMountId(base)).toBe(rcloneMountId({ ...base, volumeName: 'alias' }));
    expect(rcloneMountId(base)).not.toBe(rcloneMountId({ ...base, secretAccessKey: 's2' }));
    expect(rcloneMountId(base)).not.toBe(rcloneMountId({ ...base, remotePath: 'bucket/b' }));
    expect(rcloneMountId(base)).not.toBe(rcloneMountId({ ...base, readonly: true }));
    expect(rcloneVolumeId('workspace')).toMatch(/^[a-f0-9]{12}$/);
    expect(rcloneVolumeId('workspace')).not.toBe(rcloneVolumeId('datasets'));
    expect(isValidVolumeName('workspace-1.0_a')).toBe(true);
    expect(isValidVolumeName('../escape')).toBe(false);
    expect(isValidVolumeName('bad/name')).toBe(false);
  });

  it('builds custom S3 env vars, AI-scale chunk/read tuning, retry flags, JSON logging, and 10s dir-cache TTL', () => {
    const spec = {
      volumeName: 'workspace',
      remotePath: 'bucket',
      region: 'auto',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      endpoint: 'https://pipe.network/s3',
      forcePathStyle: true,
    };

    expect(buildRcloneEnv(spec)).toContain('RCLONE_CONFIG_REMOTE_ENDPOINT=https://pipe.network/s3');
    expect(buildRcloneEnv(spec)).toContain('RCLONE_CONFIG_REMOTE_FORCE_PATH_STYLE=true');
    expect(buildRcloneEnv(spec)).toContain('RCLONE_CONFIG_REMOTE_NO_CHECK_BUCKET=true');

    const cmd = buildRcloneMountCmd(spec, {
      mountTarget: '/mnt/rclone/data',
      cacheDir: '/cache',
      cacheMaxSize: '10G',
      minFreeSpace: '25G',
      rcSocketPath: '/rc/rclone.sock',
    });
    expect(cmd).toContain('remote:bucket');
    expect(cmd).toContain('--config');
    expect(cmd).toContain('/dev/null');
    expect(cmd).toContain('--allow-other');
    expect(cmd).toContain('--vfs-cache-min-free-space');
    expect(cmd).toContain('25G');
    expect(cmd).toContain('--s3-chunk-size');
    expect(cmd).toContain('64M');
    expect(cmd).toContain('--s3-upload-concurrency');
    expect(cmd).toContain('8');
    expect(cmd).toContain('--vfs-read-chunk-streams');
    expect(cmd).toContain('4');
    expect(cmd).toContain('--vfs-read-ahead');
    expect(cmd).toContain('256M');
    expect(cmd).toContain('--retries');
    expect(cmd).toContain('--low-level-retries');
    expect(cmd).toContain('--use-json-log');
    expect(cmd).toContain('--dir-cache-time');
    expect(cmd).toContain('10s');
    expect(cmd).toContain('--use-server-modtime');
    expect(cmd).toContain('--vfs-fast-fingerprint');
    expect(cmd).toContain('unix:///rc/rclone.sock');
    expect(cmd[0]).toContain('fusermount3 -uz');
    expect(cmd).not.toContain('--read-only');
    // Verify the generated shell wrapper parses cleanly under POSIX sh.
    expect(() => execFileSync('sh', ['-n'], { input: cmd[0] })).not.toThrow();

    const roCmd = buildRcloneMountCmd(
      { ...spec, readonly: true },
      {
        mountTarget: '/mnt/rclone/workspace',
        cacheDir: '/cache',
        cacheMaxSize: '10G',
        minFreeSpace: '25G',
        rcSocketPath: '/rc/rclone.sock',
      },
    );
    expect(roCmd).toContain('--read-only');

    const opCmd = buildRcloneMountCmd(spec, {
      mountTarget: '/mnt/rclone/data',
      cacheDir: '/cache',
      cacheMaxSize: '10G',
      minFreeSpace: '25G',
      rcSocketPath: '/rc/rclone.sock',
      bindTargets: [
        { path: '/volumes/op-111111111111/datasets', readonly: false },
        { path: '/volumes/op-222222222222/models/v1', readonly: true },
      ],
      bindingsReadyFile: '/rc/bindings-ready',
    });
    expect(opCmd).toContain('/rc/bindings-ready');
    expect(opCmd).toContain('/volumes/op-111111111111/datasets');
    expect(opCmd).toContain('/volumes/op-222222222222/models/v1');
    expect(opCmd[0]).toContain('mount -o remount,bind,ro "$TARGET" /tmp/ro-mnt');
    // Verify the multi-op bind wrapper parses cleanly under POSIX sh.
    expect(() => execFileSync('sh', ['-n'], { input: opCmd[0] })).not.toThrow();
  });

  it('parses rclone size strings into bytes', () => {
    expect(parseRcloneSizeBytes('10G')).toBe(10 * 1024 ** 3);
    expect(parseRcloneSizeBytes('512M')).toBe(512 * 1024 ** 2);
    expect(parseRcloneSizeBytes('256Ki')).toBe(256 * 1024);
    expect(parseRcloneSizeBytes('1T')).toBe(1024 ** 4);
    expect(parseRcloneSizeBytes('bad')).toBeUndefined();
  });
});
