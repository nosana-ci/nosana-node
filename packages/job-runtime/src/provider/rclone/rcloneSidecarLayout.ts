import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  CONTAINER_VOLUMES_ROOT,
  RC_AUTH_FILE_NAME,
  RCLONE_CACHE_VOLUME_PREFIX,
  STAGING_VOLUMES_DIR,
  type MountedVolumeView,
  type MountVolumeOutcome,
  type RcloneRcAuth,
  type VolumeMountSource,
} from './rcloneConfig.js';
import { RC_SOCKET_NAME } from './rcloneSidecarOptions.js';
import { isValidVolumeName, rcloneVolumeId } from './rcloneVolumeSpec.js';

export type ActiveRcloneMount = {
  mountId: string;
  volumeName: string;
  containerName: string;
  cacheVolumeName: string;
  hostDataDir: string;
  localBaseDir: string;
  localMntData: string;
  localRcSocket: string;
  readonly: boolean;
  source: VolumeMountSource;
  mountedAt?: string;
  rcAuth?: RcloneRcAuth;
  secrets: readonly string[];
};

export type SidecarLayout = {
  containerName: string;
  cacheVolumeName: string;
  localMntRoot: string;
  localMntData: string;
  localRcDir: string;
  rcAuthPath: string;
  mount: Omit<ActiveRcloneMount, 'hostDataDir'>;
};

export type SidecarLayoutInput = {
  jobId: string;
  hostDir: string;
  mountId: string;
  volumeName: string;
  secrets: readonly string[];
  readonly?: boolean;
  source?: VolumeMountSource;
  mountedAt?: string;
};

/** Generates per-mount random Basic Auth credentials for rclone's RC unix socket. */
export function createRcAuth(): RcloneRcAuth {
  return {
    user: 'nosana',
    pass: crypto.randomBytes(24).toString('base64url'),
  };
}

/**
 * Computes deterministic container, volume, and host directory paths for a mount.
 * FUSE mountpoints live under `<hostDir>/volumes/<volumeName>` (the shared staging
 * root mounted `ro,rslave` into every job container), while RC sockets and auth
 * stay isolated under `<hostDir>/rclone/<volumeId>/rc`.
 */
export function buildSidecarLayout(input: SidecarLayoutInput): SidecarLayout {
  const { jobId, hostDir, mountId, volumeName, secrets } = input;
  if (!isValidVolumeName(volumeName)) {
    throw new Error(`Invalid volume name "${volumeName}"`);
  }
  const volumeId = rcloneVolumeId(volumeName);
  const containerName = `rclone-${jobId}-${volumeId}`;
  const cacheVolumeName = `${RCLONE_CACHE_VOLUME_PREFIX}${jobId}-${volumeId}`;
  const localBaseDir = path.join(hostDir, 'rclone', volumeId);
  const localMntRoot = path.join(hostDir, STAGING_VOLUMES_DIR);
  const localMntData = path.join(localMntRoot, volumeName);
  const localRcDir = path.join(localBaseDir, 'rc');
  const localRcSocket = path.join(localRcDir, RC_SOCKET_NAME);
  const rcAuthPath = path.join(localRcDir, RC_AUTH_FILE_NAME);
  return {
    containerName,
    cacheVolumeName,
    localMntRoot,
    localMntData,
    localRcDir,
    rcAuthPath,
    mount: {
      mountId,
      volumeName,
      containerName,
      cacheVolumeName,
      localBaseDir,
      localMntData,
      localRcSocket,
      readonly: input.readonly === true,
      source: input.source ?? 'job-definition',
      mountedAt: input.mountedAt,
      secrets,
    },
  };
}

/** Reads persisted per-mount RC auth credentials (used when adopting or recovering a sidecar). */
export async function readPersistedRcAuth(rcAuthPath: string): Promise<RcloneRcAuth | undefined> {
  try {
    const raw = await fs.readFile(rcAuthPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RcloneRcAuth>;
    if (typeof parsed.user === 'string' && typeof parsed.pass === 'string') {
      return { user: parsed.user, pass: parsed.pass };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Projects an internal `ActiveRcloneMount` into the credential-free public API view. */
export function toMountedVolumeView(mount: ActiveRcloneMount): MountedVolumeView {
  return {
    name: mount.volumeName,
    type: 's3',
    path: path.posix.join(CONTAINER_VOLUMES_ROOT, mount.volumeName),
    readonly: mount.readonly,
    source: mount.source,
    ...(mount.mountedAt ? { mountedAt: mount.mountedAt } : {}),
  };
}

/** Wraps an active mount into the public `MountVolumeOutcome` shape. */
export function toMountOutcome(
  mount: ActiveRcloneMount,
  alreadyMounted: boolean,
): MountVolumeOutcome {
  return {
    volume: toMountedVolumeView(mount),
    hostDataDir: mount.hostDataDir,
    alreadyMounted,
  };
}
