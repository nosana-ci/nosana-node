import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  BINDINGS_READY_FILE_NAME,
  RC_AUTH_FILE_NAME,
  RCLONE_CACHE_VOLUME_PREFIX,
  STAGING_VOLUMES_DIR,
  type MountedVolumeView,
  type MountVolumeOutcome,
  type RcloneRcAuth,
  type VolumeMountSource,
} from './rcloneConfig.js';
import {
  canonicalizeOpTargets,
  toMountedVolumeOpViews,
  type RcloneOpMountTarget,
} from './rcloneOpTargets.js';
import { RC_SOCKET_NAME } from './rcloneSidecarOptions.js';
import { isValidVolumeName, rcloneVolumeId } from './rcloneVolumeSpec.js';

export type LocalOpTargetPath = {
  localOpRoot: string;
  localTargetPath: string;
};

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
  ops: readonly RcloneOpMountTarget[];
  localOpTargets: readonly LocalOpTargetPath[];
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
  localVolumesRoot?: string;
  localRcDir: string;
  rcAuthPath: string;
  localBindingsReadyPath?: string;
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
  ops?: readonly RcloneOpMountTarget[];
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
 * - Both `job-definition` and `api` mounts run rclone FUSE inside an isolated
 *   `<hostDir>/rclone/<dirKey>/mnt/data` directory so per-op `readonly` and op
 *   scoping can be enforced cleanly.
 * - `api` mounts additionally bind `<hostDir>/volumes` into the sidecar so the
 *   sidecar projects its single FUSE mount into each selected op's staging tree
 *   (`<hostDir>/volumes/<opDirKey>/<target>`), with per-op `ro`/`rw` bindings.
 */
export function buildSidecarLayout(input: SidecarLayoutInput): SidecarLayout {
  const { jobId, hostDir, mountId, volumeName, secrets } = input;
  const source: VolumeMountSource = input.source ?? 'job-definition';
  if (source === 'api' && !isValidVolumeName(volumeName)) {
    throw new Error(`Invalid volume name "${volumeName}"`);
  }

  const ops = source === 'api' ? canonicalizeOpTargets(input.ops ?? []) : [];
  const paths =
    source === 'api'
      ? buildApiPaths(jobId, hostDir, mountId, volumeName, ops)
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
      ops,
      localOpTargets: paths.localOpTargets,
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
  ops: readonly RcloneOpMountTarget[],
) {
  const volumeId = rcloneVolumeId(volumeName);
  // Prefix with `a` + 11 hex chars (12 chars total, matching `mountId`) so the
  // unix RC socket path stays within the 103-byte sun_path limit.
  const dirKey = `a${volumeId.slice(0, 11)}`;
  const localBaseDir = path.join(hostDir, 'rclone', dirKey);
  const localMntRoot = path.join(localBaseDir, 'mnt');
  const localVolumesRoot = path.join(hostDir, STAGING_VOLUMES_DIR);
  const localRcDir = path.join(localBaseDir, 'rc');
  const localOpTargets: LocalOpTargetPath[] = ops.map(({ opDirKey, target }) => {
    const localOpRoot = path.join(localVolumesRoot, opDirKey);
    return { localOpRoot, localTargetPath: path.join(localOpRoot, target) };
  });
  return {
    containerName: `rclone-${jobId}-api-${volumeId}`,
    cacheVolumeName: `${RCLONE_CACHE_VOLUME_PREFIX}${jobId}-${mountId}`,
    mountTargetName: 'data',
    localBaseDir,
    localMntRoot,
    localMntData: path.join(localMntRoot, 'data'),
    localVolumesRoot,
    localRcDir,
    localRcSocket: path.join(localRcDir, RC_SOCKET_NAME),
    rcAuthPath: path.join(localRcDir, RC_AUTH_FILE_NAME),
    localBindingsReadyPath: path.join(localRcDir, BINDINGS_READY_FILE_NAME),
    localOpTargets,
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
    localOpTargets: [] as LocalOpTargetPath[],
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
    ...(mount.mountedAt ? { mountedAt: mount.mountedAt } : {}),
    ops: toMountedVolumeOpViews(mount.ops),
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
