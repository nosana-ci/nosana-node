import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  toMountedVolumeOpViews,
  type MountedVolumeView,
  type VolumeAttachment,
} from '../cloudVolumes/volumeAttachments.js';
import {
  RC_AUTH_FILE_NAME,
  RCLONE_CACHE_VOLUME_PREFIX,
  type RcloneRcAuth,
} from './rcloneConfig.js';
import { MOUNT_TARGET_NAME, RC_SOCKET_NAME } from './rcloneSidecarOptions.js';
import { isValidVolumeName, rcloneVolumeId } from './rcloneVolumeSpec.js';

/** A volume served by a running rclone sidecar, and where the job's operations see it. */
export type ActiveRcloneMount = {
  /** Identity of the configuration the sidecar mounts (`rcloneMountId`). */
  mountId: string;
  volumeName: string;
  containerName: string;
  cacheVolumeName: string;
  /** The FUSE mountpoint as the container runtime sees it, for binds at container creation. */
  hostDataDir: string;
  localMntData: string;
  localRcDir: string;
  localRcSocket: string;
  attachments: readonly VolumeAttachment[];
  mountedAt: string;
  rcAuth?: RcloneRcAuth;
  secrets: readonly string[];
};

export type SidecarLayout = {
  localMntRoot: string;
  rcAuthPath: string;
  mount: Omit<ActiveRcloneMount, 'hostDataDir'>;
};

export type SidecarLayoutInput = {
  jobId: string;
  hostDir: string;
  mountId: string;
  volumeName: string;
  secrets: readonly string[];
  attachments: readonly VolumeAttachment[];
  mountedAt: string;
};

/** Generates per-mount random Basic Auth credentials for rclone's RC unix socket. */
export function createRcAuth(): RcloneRcAuth {
  return {
    user: 'nosana',
    pass: crypto.randomBytes(24).toString('base64url'),
  };
}

/**
 * Computes the container, cache volume and host directory names of the
 * sidecar serving a volume name. All but the mountpoint depend on the name
 * alone. The mountpoint is new for each sidecar, named after when it mounted:
 * a container restarted with a bind of an earlier sidecar's mountpoint finds
 * an empty directory there, never a later mount of the name that the job
 * runtime made for other operations and did not give it.
 */
export function buildSidecarLayout(input: SidecarLayoutInput): SidecarLayout {
  const { jobId, hostDir, volumeName } = input;
  if (!isValidVolumeName(volumeName)) {
    throw new Error(`Invalid volume name "${volumeName}"`);
  }
  const volumeId = rcloneVolumeId(volumeName);
  const localBaseDir = path.join(hostDir, 'rclone', volumeId);
  const localMntRoot = path.join(localBaseDir, 'mnt', String(Date.parse(input.mountedAt)));
  const localRcDir = path.join(localBaseDir, 'rc');
  return {
    localMntRoot,
    rcAuthPath: path.join(localRcDir, RC_AUTH_FILE_NAME),
    mount: {
      mountId: input.mountId,
      volumeName,
      containerName: volumeSidecarName(jobId, volumeName),
      cacheVolumeName: `${RCLONE_CACHE_VOLUME_PREFIX}${jobId}-${volumeId}`,
      localMntData: path.join(localMntRoot, MOUNT_TARGET_NAME),
      localRcDir,
      localRcSocket: path.join(localRcDir, RC_SOCKET_NAME),
      attachments: input.attachments,
      mountedAt: input.mountedAt,
      secrets: input.secrets,
    },
  };
}

/** The name of the rclone sidecar that serves the volume `volumeName`. */
export function volumeSidecarName(jobId: string, volumeName: string): string {
  return `rclone-${jobId}-${rcloneVolumeId(volumeName)}`;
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
    mountedAt: mount.mountedAt,
    ops: toMountedVolumeOpViews(mount.attachments),
  };
}
