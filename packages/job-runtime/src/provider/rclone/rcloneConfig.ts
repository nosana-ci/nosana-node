import {
  RCLONE_CACHE_VOLUME_PREFIX,
  type JobRuntimeErrorReport,
} from '../../host/contract.js';
import type { VerifyMountPropagationFn } from './rcloneMountProbe.js';
import type { StagingCapability } from './rcloneStagingCapability.js';

export { RCLONE_CACHE_VOLUME_PREFIX };

/** Pinned `rclone/rclone:1.68.2` multi-arch OCI index digest. */
export const DEFAULT_RCLONE_IMAGE =
  'rclone/rclone@sha256:74c51b8817e5431bd6d7ed27cb2a50d8ee78d77f6807b72a41ef6f898845942b';
export const DEFAULT_RCLONE_CACHE_MAX_SIZE = '10G';
export const DEFAULT_RCLONE_MIN_FREE_SPACE = '5G';
export const DEFAULT_S3_CHUNK_SIZE = '64M';
export const DEFAULT_S3_UPLOAD_CONCURRENCY = '8';
export const DEFAULT_VFS_READ_CHUNK_STREAMS = '4';
export const DEFAULT_VFS_READ_AHEAD = '256M';
export const DEFAULT_DIR_CACHE_TIME = '10s';
export const DEFAULT_RCLONE_RETRIES = '5';
export const DEFAULT_RCLONE_RETRIES_SLEEP = '2s';
export const DEFAULT_RCLONE_LOW_LEVEL_RETRIES = '10';
export const DEFAULT_RCLONE_CON_TIMEOUT = '30s';
export const DEFAULT_RCLONE_IO_TIMEOUT = '2m';
export const DEFAULT_VFS_CACHE_POLL_INTERVAL = '30s';

export const RCLONE_MOUNT_SERVICE = 'rclone-mount';
export const RCLONE_VOLUME_NAME_LABEL = 'nosana.rclone.volume';
export const RCLONE_MOUNT_ID_LABEL = 'nosana.rclone.mount-id';
export const RCLONE_VOLUME_SOURCE_LABEL = 'nosana.rclone.source';
export const RCLONE_VOLUME_READONLY_LABEL = 'nosana.rclone.readonly';
export const RCLONE_MOUNTED_AT_LABEL = 'nosana.rclone.mounted-at';
export const RC_AUTH_FILE_NAME = 'rc-auth.json';

/** Always-mounted `ro,rslave` directory inside every job container where hot volumes appear. */
export const CONTAINER_VOLUMES_ROOT = '/mnt/nosana/volumes';
/** Host subdirectory under `hostDir` bound into job containers at `CONTAINER_VOLUMES_ROOT`. */
export const STAGING_VOLUMES_DIR = 'volumes';
/** Default cap on concurrently mounted dynamic API volumes per job. */
export const DEFAULT_MAX_HOT_VOLUMES = 10;

export type VolumeMountSource = 'job-definition' | 'api';

/** Public view of an active mounted cloud volume (never contains credentials). */
export type MountedVolumeView = {
  name: string;
  type: 's3';
  path: string;
  readonly: boolean;
  source: VolumeMountSource;
  mountedAt?: string;
};

/** Outcome of unmounting a single volume via `unmountVolume`. */
export type UnmountVolumeResult = {
  name: string;
  flushed: boolean;
  flushError?: string;
};

/** Outcome of mounting a single volume via `mountVolume`. */
export type MountVolumeOutcome = {
  volume: MountedVolumeView;
  hostDataDir: string;
  alreadyMounted: boolean;
};

/** Raised when mounting a volume name already active with a different configuration. */
export class RcloneVolumeConflictError extends Error {
  constructor(volumeName: string) {
    super(`Volume "${volumeName}" is already mounted with a different configuration`);
    this.name = 'RcloneVolumeConflictError';
  }
}

/** Raised when unmounting a volume name that is not currently mounted. */
export class RcloneVolumeNotFoundError extends Error {
  constructor(volumeName: string) {
    super(`Volume "${volumeName}" is not mounted`);
    this.name = 'RcloneVolumeNotFoundError';
  }
}

/** Raised when unmounting a volume that still has open file handles without `force`. */
export class RcloneVolumeBusyError extends Error {
  constructor(
    volumeName: string,
    public readonly openFiles: number,
  ) {
    super(
      `Volume "${volumeName}" has ${openFiles} open file handle(s); close open files or pass force=true to unmount`,
    );
    this.name = 'RcloneVolumeBusyError';
  }
}

/** Raised when a job reaches the per-job limit on dynamically mounted volumes. */
export class RcloneVolumeLimitError extends Error {
  constructor(maxVolumes: number) {
    super(`Maximum of ${maxVolumes} dynamically mounted volumes per job reached`);
    this.name = 'RcloneVolumeLimitError';
  }
}

/** Raised when dynamic volumes are requested on a host/runtime without staging propagation. */
export class RcloneStagingUnsupportedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'RcloneStagingUnsupportedError';
  }
}

/** Raised when a dynamic volume mount fails due to a permanent user/config/auth error. */
export class RclonePermanentMountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RclonePermanentMountError';
  }
}

/** Raised when a volume operation arrives while the mount manager is shutting down. */
export class RcloneShuttingDownError extends Error {
  constructor() {
    super('rclone mount manager is shutting down');
    this.name = 'RcloneShuttingDownError';
  }
}

/** Configuration options for `RcloneMountManager`. */
export type RcloneMountManagerOptions = {
  jobId: string;
  hostDir: string;
  config: RcloneMountConfig;
  teeRuntime?: string;
  maxHotVolumes?: number;
  reclaimSpace?: RcloneSpaceReclaimer;
  report?: RcloneMountReporter;
  reportNodeError?: RcloneNodeErrorReporter;
  getJobSecrets?: () => readonly string[];
  outOfSpacePollIntervalMs?: number;
  mountRetryAttempts?: number;
  mountRetryBaseDelayMs?: number;
  flushStallTimeoutMs?: number;
  flushMaxWaitMs?: number;
  verifyMountPropagation?: VerifyMountPropagationFn;
  checkStagingSupport?: (localVolumesDir: string) => Promise<StagingCapability>;
};

/** Configuration for the rclone sidecar image and cache limits. */
export type RcloneMountConfig = {
  image: string;
  cacheMaxSize: string;
  minFreeSpace: string;
  /**
   * Allow private/loopback/internal S3 endpoints (e.g. local Docker S3 on
   * `NOSANA_GATEWAY`). Disabled by default to block SSRF to IMDS and host services.
   */
  allowPrivateEndpoints?: boolean;
};

/** Per-mount ephemeral Basic Auth credentials guarding rclone's RC unix socket. */
export type RcloneRcAuth = {
  user: string;
  pass: string;
};

/** Reclaim hook called proactively on mount and reactively on VFS `outOfSpace`. */
export type RcloneSpaceReclaimer = (options: {
  neededBytes?: number;
  forceEvictOne?: boolean;
}) => Promise<{ evicted?: number; freedBytes?: number } | unknown>;

export type RcloneLogLevel = 'process' | 'info' | 'success' | 'error';

/** Callback forwarding mount/flush lifecycle updates to the job's live log streams. */
export type RcloneMountReporter = (level: RcloneLogLevel, message: string) => void;

/** Callback forwarding sanitized raw diagnostic errors to the node's host-manager errors API. */
export type RcloneNodeErrorReporter = (report: JobRuntimeErrorReport) => Promise<void> | void;

/** Summary returned by `unmountAll()` so flush failures reach the job result. */
export type RcloneUnmountReport = {
  errors: string[];
};

export type VfsFlushFailureReason =
  | 'drained_with_errors'
  | 'permanent_error'
  | 'stalled'
  | 'max_wait'
  | 'unreachable';

export type VfsFlushReason = 'drained' | VfsFlushFailureReason;

/** Discriminated flush outcome: a clean drain cannot simultaneously carry `flushed: false`. */
export type VfsFlushResult =
  | {
      flushed: true;
      reason: 'drained';
      erroredFiles: 0;
      outOfSpace: boolean;
      bytesTransferred: number;
      lastError?: undefined;
    }
  | {
      flushed: false;
      reason: VfsFlushFailureReason;
      erroredFiles: number;
      outOfSpace: boolean;
      bytesTransferred: number;
      pendingFiles?: string[];
      lastError?: string;
    };

const SIZE_UNIT_MULTIPLIERS: Record<string, number> = {
  '': 1,
  b: 1,
  k: 1024,
  ki: 1024,
  m: 1024 ** 2,
  mi: 1024 ** 2,
  g: 1024 ** 3,
  gi: 1024 ** 3,
  t: 1024 ** 4,
  ti: 1024 ** 4,
};

/** Parses an rclone-style size string (e.g. `10G`, `512M`, `256Mi`) into bytes. */
export function parseRcloneSizeBytes(size: string): number | undefined {
  const match = size.trim().match(/^(\d+(?:\.\d+)?)\s*([kmgt]i?|b)?$/i);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const multiplier = SIZE_UNIT_MULTIPLIERS[(match[2] ?? '').toLowerCase()];
  if (!Number.isFinite(amount) || amount < 0 || !multiplier) return undefined;
  return Math.floor(amount * multiplier);
}
