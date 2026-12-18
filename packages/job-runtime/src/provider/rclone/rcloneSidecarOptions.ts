import path from 'node:path';
import type { ContainerCreateOptions } from 'dockerode';
import { JOB_LABEL, SERVICE_LABEL } from '@nosana/container-orchestrator';

import {
  RCLONE_MOUNT_ID_LABEL,
  RCLONE_MOUNT_SERVICE,
  RCLONE_MOUNTED_AT_LABEL,
  RCLONE_VOLUME_NAME_LABEL,
  type RcloneMountConfig,
  type RcloneRcAuth,
} from './rcloneConfig.js';
import { buildRcloneMountCmd } from './rcloneMountCommand.js';
import { buildRcloneEnv, type S3RcloneSpec } from './rcloneVolumeSpec.js';

/** Bound `rshared` from the host, so the FUSE mount under it propagates out of the sidecar. */
export const CONTAINER_MOUNT_ROOT = '/mnt/rclone';
/** Name of the FUSE mountpoint under `CONTAINER_MOUNT_ROOT` and its host directory. */
export const MOUNT_TARGET_NAME = 'data';
/**
 * Where the sidecar's FUSE mount is, in its own mount namespace: volume-bind
 * copies the volume from here, which only the node controls, never from a
 * path in an op container, which the job controls.
 */
export const SIDECAR_VOLUME_PATH = path.posix.join(CONTAINER_MOUNT_ROOT, MOUNT_TARGET_NAME);
export const CONTAINER_CACHE_DIR = '/cache';
export const CONTAINER_RC_DIR = '/rc';
export const RC_SOCKET_NAME = 'rclone.sock';

const SIDECAR_PIDS_LIMIT = 128;
const SIDECAR_STOP_TIMEOUT_SECONDS = 30;

export type RcloneSidecarPaths = {
  jobId: string;
  mountId: string;
  containerName: string;
  cacheVolumeName: string;
  hostMntRoot: string;
  hostRcDir: string;
  rcAuth?: RcloneRcAuth;
  containerRuntime?: string;
  mountedAt: string;
};

/** Builds Docker/Podman creation options for a hardened node-controlled rclone FUSE sidecar. */
export function buildRcloneSidecarOptions(
  spec: S3RcloneSpec,
  config: RcloneMountConfig,
  paths: RcloneSidecarPaths,
): ContainerCreateOptions {
  return {
    name: paths.containerName,
    Image: config.image,
    StopTimeout: SIDECAR_STOP_TIMEOUT_SECONDS,
    Entrypoint: ['sh', '-c'],
    Cmd: buildRcloneMountCmd(
      spec,
      {
        mountTarget: SIDECAR_VOLUME_PATH,
        cacheDir: CONTAINER_CACHE_DIR,
        cacheMaxSize: config.cacheMaxSize,
        minFreeSpace: config.minFreeSpace,
        rcSocketPath: path.posix.join(CONTAINER_RC_DIR, RC_SOCKET_NAME),
      },
      Boolean(paths.rcAuth),
    ),
    Env: buildRcloneEnv(spec, paths.rcAuth),
    Labels: {
      [JOB_LABEL]: paths.jobId,
      [SERVICE_LABEL]: RCLONE_MOUNT_SERVICE,
      [RCLONE_VOLUME_NAME_LABEL]: spec.volumeName,
      [RCLONE_MOUNT_ID_LABEL]: paths.mountId,
      [RCLONE_MOUNTED_AT_LABEL]: paths.mountedAt,
    },
    ...(config.allowPrivateEndpoints
      ? { NetworkingConfig: { EndpointsConfig: { NOSANA_GATEWAY: {} } } }
      : {}),
    HostConfig: buildSidecarHostConfig(paths),
  };
}

function buildSidecarHostConfig(
  paths: RcloneSidecarPaths,
): NonNullable<ContainerCreateOptions['HostConfig']> {
  // Podman needs both SELinux label disabling and AppArmor unconfinement so
  // fusermount3 succeeds on both SELinux (Fedora/RHEL) and AppArmor (Ubuntu/Debian) hosts.
  const securityOpt =
    paths.containerRuntime === 'podman'
      ? ['label=disable', 'apparmor=unconfined']
      : ['apparmor:unconfined'];
  return {
    NetworkMode: 'bridge',
    ReadonlyRootfs: true,
    PidsLimit: SIDECAR_PIDS_LIMIT,
    CapDrop: ['ALL'],
    CapAdd: ['SYS_ADMIN', 'DAC_OVERRIDE'],
    SecurityOpt: securityOpt,
    Devices: [
      {
        PathOnHost: '/dev/fuse',
        PathInContainer: '/dev/fuse',
        CgroupPermissions: 'rwm',
      },
    ],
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
  };
}
