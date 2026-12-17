import crypto from 'node:crypto';
import type {
  JobDefinition,
  S3VolumeAuth,
  S3VolumeDefinition,
  VolumeDefinition,
} from '@nosana/kit';

import {
  DEFAULT_DIR_CACHE_TIME,
  DEFAULT_RCLONE_CON_TIMEOUT,
  DEFAULT_RCLONE_IO_TIMEOUT,
  DEFAULT_RCLONE_LOW_LEVEL_RETRIES,
  DEFAULT_RCLONE_RETRIES,
  DEFAULT_RCLONE_RETRIES_SLEEP,
  DEFAULT_S3_CHUNK_SIZE,
  DEFAULT_S3_UPLOAD_CONCURRENCY,
  DEFAULT_VFS_CACHE_POLL_INTERVAL,
  DEFAULT_VFS_READ_AHEAD,
  DEFAULT_VFS_READ_CHUNK_STREAMS,
  type RcloneRcAuth,
} from './rcloneConfig.js';
import { validateS3EndpointUrl } from './rcloneEndpointGuard.js';

export type S3RcloneSpec = {
  /** Logical volume name from `JobDefinition.volumes` or Job API (used in staging path, logs, and errors). */
  volumeName: string;
  /** Bucket and optional key prefix as passed to `rclone mount remote:<remotePath>`. */
  remotePath: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Custom S3-compatible endpoint (R2, Pipe Network, Storj gateway, MinIO, etc.). */
  endpoint?: string;
  forcePathStyle: boolean;
  /** Mount the FUSE filesystem itself read-only (`rclone mount --read-only`). */
  readonly?: boolean;
};

/** Safe Docker/Podman and staging-directory volume identifier (matches `@nosana/types`). */
export const VOLUME_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
/** Bounded length so volume names stay well below Linux NAME_MAX and container name limits. */
export const MAX_VOLUME_NAME_LENGTH = 63;

/** Returns true when `value` is a safe single-segment volume name. */
export function isValidVolumeName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_VOLUME_NAME_LENGTH &&
    VOLUME_NAME_PATTERN.test(value)
  );
}

export type RcloneMountCmdOptions = {
  mountTarget: string;
  cacheDir: string;
  cacheMaxSize: string;
  minFreeSpace: string;
  rcSocketPath: string;
};

export type ParseS3VolumeOptions = {
  allowPrivateEndpoints?: boolean;
};

/** Parses a top-level `volumes.<name>` entry into an rclone mount spec. */
export function parseS3VolumeSpec(
  volumeName: string,
  volumeDef: VolumeDefinition | unknown,
  options: ParseS3VolumeOptions = {},
): S3RcloneSpec | undefined {
  if (!isS3VolumeDefinition(volumeDef)) return undefined;
  const iam = parseS3Auth(volumeDef.IAM);
  if (!iam) return undefined;

  const bucketField = readOptionalString(volumeDef, 'bucket');
  const urlField = readOptionalString(volumeDef, 'url');
  if (!bucketField.ok || !urlField.ok) return undefined;

  const remote = resolveS3Remote(bucketField.value, urlField.value, bucketField.present, options);
  if (!remote) return undefined;

  return {
    volumeName,
    ...remote,
    region: iam.REGION,
    accessKeyId: iam.ACCESS_KEY_ID,
    secretAccessKey: iam.SECRET_ACCESS_KEY,
  };
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
): { ok: true; present: boolean; value?: string } | { ok: false } {
  if (!(key in record) || record[key] === undefined) {
    return { ok: true, present: false };
  }
  return typeof record[key] === 'string'
    ? { ok: true, present: true, value: record[key] }
    : { ok: false };
}

/** Whether `name` is declared with `type: 's3'` under top-level `definition.volumes`. */
export function isDeclaredS3Volume(
  definition: JobDefinition | undefined,
  name: string,
): boolean {
  const volumes = definition?.volumes;
  if (!volumes || !(name in volumes)) return false;
  return isS3VolumeDefinition(volumes[name]);
}

/** Returns the parsed cloud volume spec if `name` is declared as S3 under top-level `volumes`. */
export function getCloudVolumeSpec(
  definition: JobDefinition | undefined,
  name: string,
  options: ParseS3VolumeOptions = {},
): S3RcloneSpec | undefined {
  const volumes = definition?.volumes;
  if (!volumes || !(name in volumes)) return undefined;
  return parseS3VolumeSpec(name, volumes[name], options);
}

/** Whether `name` is declared as a cloud-backed S3 volume on `definition`. */
export function isCloudVolume(definition: JobDefinition, name: string): boolean {
  return isDeclaredS3Volume(definition, name);
}

/** Collects every S3 credential string declared across all revisions of a job for redaction. */
export function collectJobS3Secrets(definitions: readonly JobDefinition[]): string[] {
  const secrets = new Set<string>();
  for (const definition of definitions) {
    const volumes = definition.volumes;
    if (!volumes) continue;
    for (const def of Object.values(volumes)) {
      if (!isS3VolumeDefinition(def)) continue;
      const iam = parseS3Auth(def.IAM);
      if (!iam) continue;
      secrets.add(iam.ACCESS_KEY_ID);
      secrets.add(iam.SECRET_ACCESS_KEY);
    }
  }
  return [...secrets];
}

/** Names of local volumes explicitly declared under top-level `definition.volumes`. */
export function getLocalDeclaredVolumeNames(definition: JobDefinition): string[] {
  const volumes = definition.volumes;
  if (!volumes) return [];
  return Object.entries(volumes)
    .filter(([, def]) => def.type === 'local')
    .map(([name]) => name);
}

/** Deterministic 12-char hex id for a logical volume name (safe for container names and unix sockets). */
export function rcloneVolumeId(volumeName: string): string {
  return crypto.createHash('sha256').update(volumeName).digest('hex').slice(0, 12);
}

/** Deterministic 12-char hex id for deduplicating identical cloud mounts in a job. */
export function rcloneMountId(spec: S3RcloneSpec): string {
  const secretHash = crypto
    .createHash('sha256')
    .update(spec.secretAccessKey)
    .digest('hex')
    .slice(0, 16);
  const fields = [
    spec.endpoint ?? '',
    spec.remotePath,
    spec.region,
    spec.accessKeyId,
    secretHash,
    ...(spec.readonly ? ['ro'] : []),
  ];
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(fields))
    .digest('hex')
    .slice(0, 12);
}

/**
 * Builds `RCLONE_CONFIG_REMOTE_*` and per-mount RC auth env vars so secrets
 * stay off CLI argv and out of Docker volume metadata.
 */
export function buildRcloneEnv(spec: S3RcloneSpec, rcAuth?: RcloneRcAuth): string[] {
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
  if (rcAuth) {
    env.push(`RCLONE_RC_USER=${rcAuth.user}`, `RCLONE_RC_PASS=${rcAuth.pass}`);
  }
  return env;
}

/**
 * Builds the `sh -c` argv for the rclone sidecar. Setting `umask 000` inside a
 * `0o700` RC directory lets the unprivileged job-runtime user connect to the RC
 * unix socket while preventing other host users from traversing into it; RC auth
 * is enforced via `RCLONE_RC_USER`/`RCLONE_RC_PASS` env vars.
 *
 * The signal trap forwards SIGTERM/SIGINT to rclone and falls back to lazy
 * unmount (`fusermount3 -uz` / `umount -l`) from inside the privileged sidecar
 * so live volume detach succeeds even if a running job container holds an open
 * file handle in the mount.
 */
const RCLONE_MOUNT_WRAPPER = [
  'umask 000',
  'TARGET="$1"',
  'shift',
  'rclone "$@" &',
  'PID=$!',
  'trap \'kill -TERM "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fusermount3 -u "$TARGET" 2>/dev/null || fusermount3 -uz "$TARGET" 2>/dev/null || umount -l "$TARGET" 2>/dev/null || true; exit 0\' TERM INT',
  'wait "$PID"',
].join('\n');

const RCLONE_MOUNT_TUNING_FLAGS = [
  '--vfs-cache-poll-interval',
  DEFAULT_VFS_CACHE_POLL_INTERVAL,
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
  DEFAULT_DIR_CACHE_TIME,
  '--use-server-modtime',
  '--vfs-fast-fingerprint',
  '--retries',
  DEFAULT_RCLONE_RETRIES,
  '--retries-sleep',
  DEFAULT_RCLONE_RETRIES_SLEEP,
  '--low-level-retries',
  DEFAULT_RCLONE_LOW_LEVEL_RETRIES,
  '--contimeout',
  DEFAULT_RCLONE_CON_TIMEOUT,
  '--timeout',
  DEFAULT_RCLONE_IO_TIMEOUT,
  '--use-json-log',
  '--log-level',
  'INFO',
] as const;

export function buildRcloneMountCmd(
  spec: S3RcloneSpec,
  options: RcloneMountCmdOptions,
  hasRcAuth = true,
): string[] {
  const rcAuthFlags = hasRcAuth ? [] : ['--rc-no-auth'];
  const readonlyFlags = spec.readonly ? ['--read-only'] : [];
  return [
    RCLONE_MOUNT_WRAPPER,
    '--',
    options.mountTarget,
    'mount',
    `remote:${spec.remotePath}`,
    options.mountTarget,
    '--config',
    '/dev/null',
    '--allow-other',
    '--umask',
    '0000',
    ...readonlyFlags,
    '--vfs-cache-mode',
    'full',
    '--vfs-cache-max-size',
    options.cacheMaxSize,
    '--vfs-cache-min-free-space',
    options.minFreeSpace,
    ...RCLONE_MOUNT_TUNING_FLAGS,
    '--cache-dir',
    options.cacheDir,
    '--rc',
    '--rc-addr',
    `unix://${options.rcSocketPath}`,
    ...rcAuthFlags,
  ];
}

function isS3VolumeDefinition(value: unknown): value is S3VolumeDefinition {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === 's3'
  );
}

function parseS3Auth(value: unknown): S3VolumeAuth | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { REGION, ACCESS_KEY_ID, SECRET_ACCESS_KEY } = value as Record<string, unknown>;
  if (
    !isValidRegion(REGION) ||
    !isValidCredential(ACCESS_KEY_ID) ||
    !isValidCredential(SECRET_ACCESS_KEY)
  ) {
    return undefined;
  }
  return { REGION, ACCESS_KEY_ID, SECRET_ACCESS_KEY };
}

function isValidRegion(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[\s\0]/.test(value) &&
    !/%%/.test(value)
  );
}

function isValidCredential(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    !/[\r\n\0\t]/.test(value) &&
    !/%%/.test(value)
  );
}

function resolveS3Remote(
  bucket: string | undefined,
  rawUrl: string | undefined,
  hasBucket: boolean,
  options: ParseS3VolumeOptions,
): { remotePath: string; endpoint?: string; forcePathStyle: boolean } | undefined {
  if (hasBucket) {
    return bucket ? resolveBucketRemote(bucket, rawUrl, options) : undefined;
  }
  if (!rawUrl) return undefined;
  return resolveS3UriRemote(rawUrl);
}

function resolveBucketRemote(
  bucket: string,
  rawUrl: string | undefined,
  options: ParseS3VolumeOptions,
): { remotePath: string; endpoint?: string; forcePathStyle: boolean } | undefined {
  const remotePath = validateRemotePath(bucket);
  if (!remotePath) return undefined;
  if (!rawUrl) return { remotePath, forcePathStyle: false };
  const checked = validateS3EndpointUrl(rawUrl, options);
  if (!checked.ok) return undefined;
  return { remotePath, endpoint: checked.endpoint, forcePathStyle: true };
}

function resolveS3UriRemote(
  rawUrl: string,
): { remotePath: string; forcePathStyle: boolean } | undefined {
  if (
    rawUrl !== rawUrl.trim() ||
    /[\r\n\0\t]/.test(rawUrl) ||
    /%%/.test(rawUrl) ||
    !rawUrl.startsWith('s3://')
  ) {
    return undefined;
  }
  const rest = rawUrl.slice('s3://'.length);
  if (!rest || rest.startsWith('/')) return undefined;
  const remotePath = validateRemotePath(rest);
  return remotePath ? { remotePath, forcePathStyle: false } : undefined;
}

function validateRemotePath(raw: string): string | undefined {
  if (raw !== raw.trim() || /[\r\n\0\t]/.test(raw) || /%%/.test(raw)) return undefined;
  const stripped = raw.replace(/^\/+|\/+$/g, '');
  if (!stripped || stripped.split('/').some((seg) => seg === '..')) return undefined;
  return stripped;
}
