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
  containerName: 'rclone-job-123-abcdef012345',
  cacheVolumeName: 'nosana-rclone-cache-job-123-abcdef012345',
  hostMntRoot: '/var/lib/nosana/rclone/abcdef012345/mnt',
  hostRcDir: '/var/lib/nosana/rclone/abcdef012345/rc',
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
});
