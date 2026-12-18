import { describe, expect, it } from 'vitest';

import type { RcloneMountConfig } from '../rcloneConfig.js';
import { buildRcloneSidecarOptions, type RcloneSidecarPaths } from '../rcloneSidecarOptions.js';
import type { S3RcloneSpec } from '../rcloneVolumeSpec.js';

const SPEC: S3RcloneSpec = {
  volumeName: 'workspace',
  remotePath: 'my-bucket/data',
  region: 'us-east-1',
  accessKeyId: 'AKIA_TEST',
  secretAccessKey: 'secret-test',
  endpoint: 'https://r2.example.com',
  forcePathStyle: true,
};

const CONFIG: RcloneMountConfig = {
  image: 'rclone/rclone:1.68.2',
  cacheMaxSize: '10G',
  minFreeSpace: '25G',
};

const BASE_PATHS: RcloneSidecarPaths = {
  jobId: 'job-123',
  mountId: 'abcdef012345',
  containerName: 'rclone-job-123-0123456789ab',
  cacheVolumeName: 'nosana-rclone-cache-job-123-0123456789ab',
  hostMntRoot: '/var/lib/nosana/rclone/0123456789ab/mnt',
  hostRcDir: '/var/lib/nosana/rclone/0123456789ab/rc',
  mountedAt: '2026-01-01T00:00:00.000Z',
};

describe('buildRcloneSidecarOptions', () => {
  it('sets both label=disable and apparmor=unconfined on Podman so FUSE works on SELinux and AppArmor hosts', () => {
    const options = buildRcloneSidecarOptions(SPEC, CONFIG, {
      ...BASE_PATHS,
      containerRuntime: 'podman',
    });

    expect(options.HostConfig?.SecurityOpt).toEqual(['label=disable', 'apparmor=unconfined']);
  });

  it('sets apparmor:unconfined on Docker and when runtime is unspecified', () => {
    const dockerOptions = buildRcloneSidecarOptions(SPEC, CONFIG, {
      ...BASE_PATHS,
      containerRuntime: 'docker',
    });
    const defaultOptions = buildRcloneSidecarOptions(SPEC, CONFIG, BASE_PATHS);

    expect(dockerOptions.HostConfig?.SecurityOpt).toEqual(['apparmor:unconfined']);
    expect(defaultOptions.HostConfig?.SecurityOpt).toEqual(['apparmor:unconfined']);
  });

  it('mounts at /mnt/rclone/data and labels what a restarted job runtime recovers it by', () => {
    const options = buildRcloneSidecarOptions(SPEC, CONFIG, BASE_PATHS);

    expect(options.Cmd).toContain('/mnt/rclone/data');
    expect(options.Labels).toMatchObject({
      'nosana.rclone.volume': 'workspace',
      'nosana.rclone.mount-id': 'abcdef012345',
      'nosana.rclone.mounted-at': '2026-01-01T00:00:00.000Z',
    });
    expect(options.HostConfig?.Mounts?.map((mount) => mount.Target)).toEqual([
      '/mnt/rclone',
      '/cache',
      '/rc',
    ]);
    expect(options.HostConfig?.Tmpfs).toBeUndefined();
  });
});
