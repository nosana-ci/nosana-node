import path from 'node:path';
import type { ContainerCreateOptions } from 'dockerode';
import { JOB_LABEL, SERVICE_LABEL } from '@nosana/container-orchestrator';

import {
  buildRcloneEnv,
  buildRcloneMountCmd,
  RCLONE_MOUNT_SERVICE,
  type RcloneMountConfig,
  type S3RcloneSpec,
} from './rcloneVolumeSpec.js';

export const CONTAINER_MOUNT_ROOT = '/mnt/rclone';
export const CONTAINER_MOUNT_DATA = '/mnt/rclone/data';
export const CONTAINER_CACHE_DIR = '/cache';
export const CONTAINER_RC_DIR = '/rc';
export const RC_SOCKET_NAME = 'rclone.sock';

export type RcloneSidecarPaths = {
  jobId: string;
  containerName: string;
  cacheVolumeName: string;
  hostMntRoot: string;
  hostRcDir: string;
};

/** Builds Docker/Podman creation options for a privileged node-controlled rclone FUSE sidecar. */
export function buildRcloneSidecarOptions(
  spec: S3RcloneSpec,
  config: RcloneMountConfig,
  paths: RcloneSidecarPaths,
): ContainerCreateOptions {
  return {
    name: paths.containerName,
    Image: config.image,
    Entrypoint: ['sh', '-c'],
    Cmd: buildRcloneMountCmd(spec, {
      mountTarget: CONTAINER_MOUNT_DATA,
      cacheDir: CONTAINER_CACHE_DIR,
      cacheMaxSize: config.cacheMaxSize,
      minFreeSpace: config.minFreeSpace,
      rcSocketPath: path.posix.join(CONTAINER_RC_DIR, RC_SOCKET_NAME),
    }),
    Env: buildRcloneEnv(spec),
    Labels: {
      [JOB_LABEL]: paths.jobId,
      [SERVICE_LABEL]: RCLONE_MOUNT_SERVICE,
    },
    NetworkingConfig: {
      EndpointsConfig: { NOSANA_GATEWAY: {} },
    },
    HostConfig: {
      NetworkMode: 'bridge',
      Devices: [
        {
          PathOnHost: '/dev/fuse',
          PathInContainer: '/dev/fuse',
          CgroupPermissions: 'rwm',
        },
      ],
      CapAdd: ['SYS_ADMIN'],
      SecurityOpt: ['apparmor:unconfined'],
      Mounts: [
        {
          Type: 'bind',
          Source: paths.hostMntRoot,
          Target: CONTAINER_MOUNT_ROOT,
          BindOptions: { Propagation: 'rshared' },
        },
        {
          Type: 'volume',
          Source: paths.cacheVolumeName,
          Target: CONTAINER_CACHE_DIR,
        },
        {
          Type: 'bind',
          Source: paths.hostRcDir,
          Target: CONTAINER_RC_DIR,
        },
      ],
    },
  };
}
