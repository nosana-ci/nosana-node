import path from 'node:path';
import type { ContainerCreateOptions } from 'dockerode';
import { JOB_LABEL, SERVICE_LABEL } from '@nosana/container-orchestrator';

import {
  BINDINGS_READY_FILE_NAME,
  RCLONE_MOUNT_ID_LABEL,
  RCLONE_MOUNT_SERVICE,
  RCLONE_MOUNTED_AT_LABEL,
  RCLONE_VOLUME_NAME_LABEL,
  RCLONE_VOLUME_OPS_LABEL,
  RCLONE_VOLUME_READONLY_LABEL,
  RCLONE_VOLUME_SOURCE_LABEL,
  type RcloneMountConfig,
  type RcloneRcAuth,
  type VolumeMountSource,
} from './rcloneConfig.js';
import { buildRcloneMountCmd } from './rcloneMountCommand.js';
import {
  buildSidecarBindTargets,
  serializeOpTargetsLabel,
  type RcloneOpMountTarget,
} from './rcloneOpTargets.js';
import { buildRcloneEnv, type S3RcloneSpec } from './rcloneVolumeSpec.js';

export const CONTAINER_MOUNT_ROOT = '/mnt/rclone';
export const CONTAINER_VOLUMES_BIND_ROOT = '/volumes';
export const CONTAINER_CACHE_DIR = '/cache';
export const CONTAINER_RC_DIR = '/rc';
export const RC_SOCKET_NAME = 'rclone.sock';

const SIDECAR_PIDS_LIMIT = 128;
const SIDECAR_STOP_TIMEOUT_SECONDS = 30;
const SIDECAR_TMPFS_OPTIONS = 'rw,nosuid,nodev,size=4m';

export type SidecarHostOpRoot = {
  opDirKey: string;
  hostOpRoot: string;
};

export type RcloneSidecarPaths = {
  jobId: string;
  mountId: string;
  containerName: string;
  cacheVolumeName: string;
  hostMntRoot: string;
  hostOpRoots?: readonly SidecarHostOpRoot[];
  hostRcDir: string;
  mountTargetName?: string;
  rcAuth?: RcloneRcAuth;
  containerRuntime?: string;
  source?: VolumeMountSource;
  ops?: readonly RcloneOpMountTarget[];
  mountedAt?: string;
};

/** Builds Docker/Podman creation options for a hardened node-controlled rclone FUSE sidecar. */
export function buildRcloneSidecarOptions(
  spec: S3RcloneSpec,
  config: RcloneMountConfig,
  paths: RcloneSidecarPaths,
): ContainerCreateOptions {
  const mountTarget = path.posix.join(
    CONTAINER_MOUNT_ROOT,
    paths.mountTargetName ?? 'data',
  );
  const ops = paths.ops ?? [];
  const bindTargets =
    ops.length > 0 && paths.hostOpRoots?.length
      ? buildSidecarBindTargets(ops, CONTAINER_VOLUMES_BIND_ROOT)
      : undefined;
  return {
    name: paths.containerName,
    Image: config.image,
    StopTimeout: SIDECAR_STOP_TIMEOUT_SECONDS,
    Entrypoint: ['sh', '-c'],
    Cmd: buildRcloneMountCmd(
      spec,
      {
        mountTarget,
        cacheDir: CONTAINER_CACHE_DIR,
        cacheMaxSize: config.cacheMaxSize,
        minFreeSpace: config.minFreeSpace,
        rcSocketPath: path.posix.join(CONTAINER_RC_DIR, RC_SOCKET_NAME),
        bindTargets,
        bindingsReadyFile: bindTargets
          ? path.posix.join(CONTAINER_RC_DIR, BINDINGS_READY_FILE_NAME)
          : undefined,
      },
      Boolean(paths.rcAuth),
    ),
    Env: buildRcloneEnv(spec, paths.rcAuth),
    Labels: {
      [JOB_LABEL]: paths.jobId,
      [SERVICE_LABEL]: RCLONE_MOUNT_SERVICE,
      [RCLONE_VOLUME_NAME_LABEL]: spec.volumeName,
      [RCLONE_MOUNT_ID_LABEL]: paths.mountId,
      [RCLONE_VOLUME_SOURCE_LABEL]: paths.source ?? 'job-definition',
      [RCLONE_VOLUME_READONLY_LABEL]: String(spec.readonly === true),
      ...(ops.length > 0 ? { [RCLONE_VOLUME_OPS_LABEL]: serializeOpTargetsLabel(ops) } : {}),
      ...(paths.mountedAt ? { [RCLONE_MOUNTED_AT_LABEL]: paths.mountedAt } : {}),
    },
    ...(config.allowPrivateEndpoints
      ? { NetworkingConfig: { EndpointsConfig: { NOSANA_GATEWAY: {} } } }
      : {}),
    HostConfig: buildSidecarHostConfig(paths, Boolean(bindTargets)),
  };
}

function buildSidecarHostConfig(
  paths: RcloneSidecarPaths,
  hasOpBindings: boolean,
): NonNullable<ContainerCreateOptions['HostConfig']> {
  // Podman needs both SELinux label disabling and AppArmor unconfinement so
  // fusermount3 succeeds on both SELinux (Fedora/RHEL) and AppArmor (Ubuntu/Debian) hosts.
  const securityOpt =
    paths.containerRuntime === 'podman'
      ? ['label=disable', 'apparmor=unconfined']
      : ['apparmor:unconfined'];
  const opMounts =
    hasOpBindings && paths.hostOpRoots?.length
      ? paths.hostOpRoots.map(({ opDirKey, hostOpRoot }) => ({
          Type: 'bind' as const,
          Source: hostOpRoot,
          Target: path.posix.join(CONTAINER_VOLUMES_BIND_ROOT, opDirKey),
          BindOptions: { Propagation: 'rshared' as const },
        }))
      : [];
  const mounts: NonNullable<NonNullable<ContainerCreateOptions['HostConfig']>['Mounts']> = [
    {
      Type: 'bind',
      Source: paths.hostMntRoot,
      Target: CONTAINER_MOUNT_ROOT,
      BindOptions: { Propagation: 'rshared' },
    },
    ...opMounts,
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
  ];
  return {
    NetworkMode: 'bridge',
    ReadonlyRootfs: true,
    ...(hasOpBindings ? { Tmpfs: { '/tmp': SIDECAR_TMPFS_OPTIONS } } : {}),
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
    Mounts: mounts,
  };
}
