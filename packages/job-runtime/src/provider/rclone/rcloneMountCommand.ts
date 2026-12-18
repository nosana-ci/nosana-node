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
} from './rcloneConfig.js';
import type { RcloneMountCmdOptions, S3RcloneSpec } from './rcloneVolumeSpec.js';

/**
 * `sh -c` wrapper that runs rclone and unmounts its FUSE mount when stopped.
 * Setting `umask 000` inside a `0o700` RC dir lets the unprivileged job-runtime
 * user connect to the RC unix socket while preventing other host users from
 * traversing into it; RC auth is enforced via `RCLONE_RC_USER`/`RCLONE_RC_PASS`.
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

/** Builds the `sh -c` argv for the rclone FUSE sidecar. */
export function buildRcloneMountCmd(
  spec: S3RcloneSpec,
  options: RcloneMountCmdOptions,
  hasRcAuth = true,
): string[] {
  return [RCLONE_MOUNT_WRAPPER, '--', options.mountTarget, ...buildRcloneArgs(spec, options, hasRcAuth)];
}

function buildRcloneArgs(
  spec: S3RcloneSpec,
  options: RcloneMountCmdOptions,
  hasRcAuth: boolean,
): string[] {
  const rcAuthFlags = hasRcAuth ? [] : ['--rc-no-auth'];
  return [
    'mount',
    `remote:${spec.remotePath}`,
    options.mountTarget,
    '--config',
    '/dev/null',
    '--allow-other',
    '--umask',
    '0000',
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
