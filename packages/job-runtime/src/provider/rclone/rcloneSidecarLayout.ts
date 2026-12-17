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
  mountTargetName: string;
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
  mountTargetName: string;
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

/** Internal tracking key separating job-definition mounts from API hot-mounted volumes. */
export function mountTrackingKey(
  source: VolumeMountSource,
  volumeName: string,
  mountId: string,
): string {
  return source === 'api' ? `api:${volumeName}` : `def:${mountId}`;
}

/** Returns true when `key` belongs to an API hot-mounted volume. */
export function isApiTrackingKey(key: string): boolean {
  return key.startsWith('api:');
}

/** Generates per-mount random Basic Auth credentials for rclone's RC unix socket. */
export function createRcAuth(): RcloneRcAuth {
  return {
    user: 'nosana',
    pass: crypto.randomBytes(24).toString('base64url'),
  };
}

/**
 * Computes deterministic container, volume, and host directory paths for a mount:
 * - `job-definition` volumes mount into isolated per-mount directories
 *   (`<hostDir>/rclone/<mountId>/mnt/data`) so per-op `readonly` and volume
 *   scoping cannot be bypassed through `/mnt/nosana/volumes`.
 * - `api` hot-mounted volumes mount into `<hostDir>/volumes/<volumeName>` (the
 *   shared staging root mounted `ro,rslave` into job containers), while their RC
 *   sockets stay isolated under `<hostDir>/rclone/api-<volumeId>/rc` and VFS
 *   cache volumes remain keyed by `mountId` to prevent cross-bucket cache reuse.
 */
export function buildSidecarLayout(input: SidecarLayoutInput): SidecarLayout {
  const { jobId, hostDir, mountId, volumeName, secrets } = input;
  const source: VolumeMountSource = input.source ?? 'job-definition';
  if (source === 'api' && !isValidVolumeName(volumeName)) {
    throw new Error(`Invalid volume name "${volumeName}"`);
  }

  const paths =
    source === 'api'
      ? buildApiPaths(jobId, hostDir, mountId, volumeName)
      : buildDefinitionPaths(jobId, hostDir, mountId);

  return {
    ...paths,
    mount: {
      mountId,
      volumeName,
      mountTargetName: paths.mountTargetName,
      containerName: paths.containerName,
      cacheVolumeName: paths.cacheVolumeName,
      localBaseDir: paths.localBaseDir,
      localMntData: paths.localMntData,
      localRcSocket: paths.localRcSocket,
      readonly: input.readonly === true,
      source,
      mountedAt: input.mountedAt,
      secrets,
    },
  };
}

function buildApiPaths(
  jobId: string,
  hostDir: string,
  mountId: string,
  volumeName: string,
) {
  const volumeId = rcloneVolumeId(volumeName);
  // Prefix with `a` + 11 hex chars (12 chars total, matching `mountId`) so the
  // unix RC socket path stays within the 103-byte sun_path limit.
  const dirKey = `a${volumeId.slice(0, 11)}`;
  const localBaseDir = path.join(hostDir, 'rclone', dirKey);
  const localMntRoot = path.join(hostDir, STAGING_VOLUMES_DIR);
  const localRcDir = path.join(localBaseDir, 'rc');
  return {
    containerName: `rclone-${jobId}-api-${volumeId}`,
    cacheVolumeName: `${RCLONE_CACHE_VOLUME_PREFIX}${jobId}-${mountId}`,
    mountTargetName: volumeName,
    localBaseDir,
    localMntRoot,
    localMntData: path.join(localMntRoot, volumeName),
    localRcDir,
    localRcSocket: path.join(localRcDir, RC_SOCKET_NAME),
    rcAuthPath: path.join(localRcDir, RC_AUTH_FILE_NAME),
  };
}

function buildDefinitionPaths(jobId: string, hostDir: string, mountId: string) {
  const localBaseDir = path.join(hostDir, 'rclone', mountId);
  const localMntRoot = path.join(localBaseDir, 'mnt');
  const localRcDir = path.join(localBaseDir, 'rc');
  return {
    containerName: `rclone-${jobId}-${mountId}`,
    cacheVolumeName: `${RCLONE_CACHE_VOLUME_PREFIX}${jobId}-${mountId}`,
    mountTargetName: 'data',
    localBaseDir,
    localMntRoot,
    localMntData: path.join(localMntRoot, 'data'),
    localRcDir,
    localRcSocket: path.join(localRcDir, RC_SOCKET_NAME),
    rcAuthPath: path.join(localRcDir, RC_AUTH_FILE_NAME),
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
