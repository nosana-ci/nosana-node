import crypto from 'node:crypto';
import type { JobDefinition, S3Auth } from '@nosana/kit';

export const DEFAULT_RCLONE_IMAGE = 'rclone/rclone:1.68.2';
export const DEFAULT_RCLONE_CACHE_MAX_SIZE = '10G';
export const DEFAULT_RCLONE_MIN_FREE_SPACE = '5G';
export const DEFAULT_S3_CHUNK_SIZE = '64M';
export const DEFAULT_S3_UPLOAD_CONCURRENCY = '8';
export const DEFAULT_VFS_READ_CHUNK_STREAMS = '4';
export const DEFAULT_VFS_READ_AHEAD = '256M';
export const SINGLE_WRITER_DIR_CACHE_TIME = '5m';
export const SHARED_DIR_CACHE_TIME = '10s';
export const RCLONE_MOUNT_SERVICE = 'rclone-mount';

export type RcloneMountConfig = {
  image: string;
  cacheMaxSize: string;
  minFreeSpace: string;
};

/** Reclaim hook called proactively on mount and reactively on VFS `outOfSpace`. */
export type RcloneSpaceReclaimer = (options: {
  neededBytes?: number;
  forceEvictOne?: boolean;
}) => Promise<unknown>;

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

/** Local job-scoped volume definition under `JobDefinition.volumes` (matches kit !183). */
export type LocalVolumeDefinition = {
  type: 'local';
};

/** PoC top-level S3 cloud volume definition extending `JobDefinition.volumes`. */
export type S3VolumeDefinition = {
  type: 's3';
  bucket?: string;
  url?: string;
  /** Set true when multiple nodes share the bucket concurrently (uses shorter dir-cache TTL). */
  shared?: boolean;
  IAM: S3Auth;
};

export type JobCloudVolumes = Record<string, LocalVolumeDefinition | S3VolumeDefinition>;

export type JobDefinitionWithVolumes = Omit<JobDefinition, 'volumes'> & {
  volumes?: JobCloudVolumes;
};

export type S3RcloneSpec = {
  /** Bucket and optional key prefix as passed to `rclone mount remote:<remotePath>`. */
  remotePath: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Custom S3-compatible endpoint (R2, Pipe Network, Storj gateway, MinIO, etc.). */
  endpoint?: string;
  forcePathStyle: boolean;
  /** Shorten dir-cache TTL when multiple nodes read/write the same remote concurrently. */
  shared: boolean;
};

export type RcloneMountCmdOptions = {
  mountTarget: string;
  cacheDir: string;
  cacheMaxSize: string;
  minFreeSpace: string;
  rcSocketPath: string;
};

const VOLUME_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

/** Parses a top-level `volumes.<name>` entry into an rclone mount spec. */
export function parseS3VolumeSpec(volumeDef: unknown): S3RcloneSpec | undefined {
  if (!isRecord(volumeDef) || volumeDef.type !== 's3') return undefined;
  if (volumeDef.shared !== undefined && typeof volumeDef.shared !== 'boolean') {
    return undefined;
  }
  const iam = parseS3Auth(volumeDef.IAM);
  if (!iam) return undefined;

  const bucket = typeof volumeDef.bucket === 'string' ? volumeDef.bucket.trim() : undefined;
  const rawUrl = typeof volumeDef.url === 'string' ? volumeDef.url.trim() : undefined;
  const remote = resolveS3Remote(bucket, rawUrl);
  if (!remote) return undefined;

  return {
    ...remote,
    region: iam.REGION,
    accessKeyId: iam.ACCESS_KEY_ID,
    secretAccessKey: iam.SECRET_ACCESS_KEY,
    shared: volumeDef.shared === true,
  };
}

/** Returns the parsed cloud volume spec if `name` is declared under top-level `volumes`. */
export function getCloudVolumeSpec(
  definition: JobDefinition | undefined,
  name: string,
): S3RcloneSpec | undefined {
  const volumes = (definition as JobDefinitionWithVolumes | undefined)?.volumes;
  if (!isRecord(volumes) || !(name in volumes)) return undefined;
  return parseS3VolumeSpec(volumes[name]);
}

/** Whether `name` is declared as a cloud-backed S3 volume on `definition`. */
export function isCloudVolume(definition: JobDefinition, name: string): boolean {
  return getCloudVolumeSpec(definition, name) !== undefined;
}

/** Names of local volumes explicitly declared under top-level `definition.volumes`. */
export function getLocalDeclaredVolumeNames(definition: JobDefinition): string[] {
  const volumes = (definition as JobDefinitionWithVolumes).volumes;
  if (!isRecord(volumes)) return [];
  return Object.entries(volumes)
    .filter(([, def]) => isLocalVolumeDefinition(def))
    .map(([name]) => name);
}

/**
 * Validates PoC-only volume extensions (`top-level volumes` and boolean
 * `op.args.volumes[].readonly`) and returns a shallow copy stripped of those
 * fields so `@nosana/kit`'s strict `validateJobDefinition` accepts them without
 * requiring an unpublished kit release.
 */
export function validateAndStripPocVolumes(
  input: unknown,
): { ok: true; stripped: unknown } | { ok: false; error: string } {
  if (!isRecord(input)) return { ok: true, stripped: input };

  if ('volumes' in input && input.volumes !== undefined) {
    const error = validateCloudVolumesMap(input.volumes);
    if (error) return { ok: false, error };
  }

  const copy: Record<string, unknown> = { ...input };
  delete copy.volumes;
  if (Array.isArray(copy.ops)) {
    copy.ops = copy.ops.map(stripOpVolumeReadonly);
  }
  return { ok: true, stripped: copy };
}

/** Deterministic 12-char hex id for deduplicating identical cloud mounts in a job. */
export function rcloneMountId(spec: S3RcloneSpec): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        spec.endpoint ?? '',
        spec.remotePath,
        spec.region,
        spec.accessKeyId,
      ]),
    )
    .digest('hex')
    .slice(0, 12);
}

/**
 * Builds in-memory `RCLONE_CONFIG_REMOTE_*` env vars so credentials never touch
 * disk or Docker volume metadata.
 */
export function buildRcloneEnv(spec: S3RcloneSpec): string[] {
  const env = [
    'RCLONE_CONFIG_REMOTE_TYPE=s3',
    `RCLONE_CONFIG_REMOTE_PROVIDER=${spec.endpoint ? 'Other' : 'AWS'}`,
    `RCLONE_CONFIG_REMOTE_REGION=${spec.region}`,
    `RCLONE_CONFIG_REMOTE_ACCESS_KEY_ID=${spec.accessKeyId}`,
    `RCLONE_CONFIG_REMOTE_SECRET_ACCESS_KEY=${spec.secretAccessKey}`,
    // Scoped BYO S3 credentials typically lack CreateBucket/ListAllMyBuckets.
    'RCLONE_CONFIG_REMOTE_NO_CHECK_BUCKET=true',
  ];
  if (spec.endpoint) {
    env.push(`RCLONE_CONFIG_REMOTE_ENDPOINT=${spec.endpoint}`);
  }
  if (spec.forcePathStyle) {
    env.push('RCLONE_CONFIG_REMOTE_FORCE_PATH_STYLE=true');
  }
  return env;
}

/**
 * Builds the `sh -c` argv for the rclone sidecar. Setting `umask 000` before
 * `exec rclone` lets the unprivileged job-runtime user connect to the RC unix
 * socket created by rclone; `--umask 0000` on the FUSE mount lets non-root job
 * containers write cleanly while readonly mounts stay enforced by the kernel
 * bind mount (`ReadOnly: true`).
 */
export function buildRcloneMountCmd(
  spec: S3RcloneSpec,
  options: RcloneMountCmdOptions,
): string[] {
  return [
    'umask 000 && exec rclone "$@"',
    '--',
    'mount',
    `remote:${spec.remotePath}`,
    options.mountTarget,
    '--allow-other',
    '--umask',
    '0000',
    '--vfs-cache-mode',
    'full',
    '--vfs-cache-max-size',
    options.cacheMaxSize,
    '--vfs-cache-min-free-space',
    options.minFreeSpace,
    '--vfs-write-back',
    '5s',
    '--vfs-read-chunk-streams',
    DEFAULT_VFS_READ_CHUNK_STREAMS,
    '--vfs-read-ahead',
    DEFAULT_VFS_READ_AHEAD,
    '--s3-chunk-size',
    DEFAULT_S3_CHUNK_SIZE,
    '--s3-upload-concurrency',
    DEFAULT_S3_UPLOAD_CONCURRENCY,
    '--dir-cache-time',
    spec.shared ? SHARED_DIR_CACHE_TIME : SINGLE_WRITER_DIR_CACHE_TIME,
    '--cache-dir',
    options.cacheDir,
    '--rc',
    '--rc-addr',
    `unix://${options.rcSocketPath}`,
    '--rc-no-auth',
  ];
}

function validateCloudVolumesMap(volumes: unknown): string | undefined {
  if (!isRecord(volumes)) return 'volumes must be an object mapping volume names to definitions';
  for (const [name, def] of Object.entries(volumes)) {
    if (!VOLUME_NAME_PATTERN.test(name)) {
      return `invalid volume name "${name}"`;
    }
    if (!isLocalVolumeDefinition(def) && !parseS3VolumeSpec(def)) {
      return `invalid volume definition for "${name}"`;
    }
  }
  return undefined;
}

function isLocalVolumeDefinition(value: unknown): value is LocalVolumeDefinition {
  return isRecord(value) && value.type === 'local' && Object.keys(value).length === 1;
}

function stripOpVolumeReadonly(op: unknown): unknown {
  if (!isRecord(op) || op.type !== 'container/run') return op;
  if (!isRecord(op.args) || !Array.isArray(op.args.volumes)) return op;
  return {
    ...op,
    args: {
      ...op.args,
      volumes: op.args.volumes.map(stripVolumeReadonly),
    },
  };
}

function stripVolumeReadonly(volume: unknown): unknown {
  if (!isRecord(volume) || typeof volume.readonly !== 'boolean') return volume;
  const copy = { ...volume };
  delete copy.readonly;
  return copy;
}

function parseS3Auth(value: unknown): S3Auth | undefined {
  if (!isRecord(value)) return undefined;
  const { REGION, ACCESS_KEY_ID, SECRET_ACCESS_KEY } = value;
  if (
    typeof REGION !== 'string' ||
    typeof ACCESS_KEY_ID !== 'string' ||
    typeof SECRET_ACCESS_KEY !== 'string' ||
    !ACCESS_KEY_ID.trim() ||
    !SECRET_ACCESS_KEY.trim()
  ) {
    return undefined;
  }
  return { REGION, ACCESS_KEY_ID, SECRET_ACCESS_KEY };
}

function resolveS3Remote(
  bucket: string | undefined,
  rawUrl: string | undefined,
): { remotePath: string; endpoint?: string; forcePathStyle: boolean } | undefined {
  if (bucket && rawUrl && /^https?:\/\//i.test(rawUrl)) {
    return {
      remotePath: stripSlashes(bucket),
      endpoint: rawUrl.replace(/\/+$/, ''),
      forcePathStyle: true,
    };
  }
  if (rawUrl && /^s3:\/\//i.test(rawUrl)) {
    const remotePath = stripSlashes(rawUrl.slice('s3://'.length));
    return remotePath ? { remotePath, forcePathStyle: false } : undefined;
  }
  if (bucket && !rawUrl) {
    return { remotePath: stripSlashes(bucket), forcePathStyle: false };
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}
