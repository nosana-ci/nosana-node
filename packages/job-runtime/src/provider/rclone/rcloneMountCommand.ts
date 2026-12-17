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
import type { SidecarBindTarget } from './rcloneOpTargets.js';
import type { RcloneMountCmdOptions, S3RcloneSpec } from './rcloneVolumeSpec.js';

/**
 * Simple `sh -c` wrapper for single-mount (`job-definition`) sidecars.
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

/**
 * Multi-op `sh -c` wrapper for dynamic Job API volumes. Mounts FUSE once at
 * `$1` (`/mnt/rclone/data`), then bind-mounts it into each selected op's
 * `rshared` staging target (staging `ro` targets through a private `/tmp/ro-mnt`
 * so propagated slave mounts in op containers arrive already read-only).
 */
const RCLONE_OP_BIND_WRAPPER = [
  'set -u',
  'umask 000',
  'TARGET="$1"',
  'READY_FILE="$2"',
  'BIND_COUNT="$3"',
  'shift 3',
  ': > /tmp/bind-spec',
  ': > /tmp/bind-paths',
  'i=0',
  'while [ "$i" -lt "$BIND_COUNT" ]; do',
  '  printf \'%s %s\\n\' "$1" "$2" >> /tmp/bind-spec',
  '  printf \'%s\\n\' "$2" >> /tmp/bind-paths',
  '  shift 2',
  '  i=$((i + 1))',
  'done',
  'cleanup() {',
  '  rm -f "$READY_FILE" 2>/dev/null || true',
  '  while IFS= read -r bp; do',
  '    [ -n "$bp" ] || continue',
  '    umount "$bp" 2>/dev/null || umount -l "$bp" 2>/dev/null || true',
  '  done < /tmp/bind-paths',
  '  umount /tmp/ro-mnt 2>/dev/null || true',
  '  rmdir /tmp/ro-mnt 2>/dev/null || true',
  '  kill -TERM "$PID" 2>/dev/null || true',
  '  wait "$PID" 2>/dev/null || true',
  '  fusermount3 -u "$TARGET" 2>/dev/null || fusermount3 -uz "$TARGET" 2>/dev/null || umount -l "$TARGET" 2>/dev/null || true',
  '}',
  'rclone "$@" &',
  'PID=$!',
  'trap \'cleanup; exit 0\' TERM INT',
  'n=0',
  'while ! mountpoint -q "$TARGET"; do',
  '  kill -0 "$PID" 2>/dev/null || { wait "$PID"; exit $?; }',
  '  n=$((n + 1))',
  '  [ "$n" -ge 300 ] && { cleanup; exit 1; }',
  '  sleep 0.1',
  'done',
  'HAS_RO=0',
  'while IFS=\' \' read -r mode bp; do',
  '  [ "$mode" = "ro" ] && HAS_RO=1',
  'done < /tmp/bind-spec',
  'if [ "$HAS_RO" -eq 1 ]; then',
  '  mkdir -p /tmp/ro-mnt || { cleanup; exit 1; }',
  '  mount --bind "$TARGET" /tmp/ro-mnt || { cleanup; exit 1; }',
  '  mount -o remount,bind,ro "$TARGET" /tmp/ro-mnt || { cleanup; exit 1; }',
  'fi',
  'while IFS=\' \' read -r mode bp; do',
  '  [ -n "$bp" ] || continue',
  '  mkdir -p "$bp" || { cleanup; exit 1; }',
  '  if [ "$mode" = "ro" ]; then',
  '    mount --bind /tmp/ro-mnt "$bp" || { cleanup; exit 1; }',
  '  else',
  '    mount --bind "$TARGET" "$bp" || { cleanup; exit 1; }',
  '  fi',
  'done < /tmp/bind-spec',
  'if [ "$HAS_RO" -eq 1 ]; then',
  '  umount /tmp/ro-mnt 2>/dev/null || true',
  '  rmdir /tmp/ro-mnt 2>/dev/null || true',
  'fi',
  ': > "$READY_FILE"',
  'wait "$PID"',
  'CODE=$?',
  'cleanup',
  'exit "$CODE"',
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

/** Builds the `sh -c` argv for the rclone FUSE sidecar (single or multi-op bind). */
export function buildRcloneMountCmd(
  spec: S3RcloneSpec,
  options: RcloneMountCmdOptions,
  hasRcAuth = true,
): string[] {
  const rcloneArgs = buildRcloneArgs(spec, options, hasRcAuth);
  const bindTargets = options.bindTargets;
  if (!bindTargets?.length) {
    return [RCLONE_MOUNT_WRAPPER, '--', options.mountTarget, ...rcloneArgs];
  }
  const flatBindings = flattenBindTargets(bindTargets);
  return [
    RCLONE_OP_BIND_WRAPPER,
    '--',
    options.mountTarget,
    options.bindingsReadyFile ?? '/rc/bindings-ready',
    String(bindTargets.length),
    ...flatBindings,
    ...rcloneArgs,
  ];
}

function buildRcloneArgs(
  spec: S3RcloneSpec,
  options: RcloneMountCmdOptions,
  hasRcAuth: boolean,
): string[] {
  const rcAuthFlags = hasRcAuth ? [] : ['--rc-no-auth'];
  const readonlyFlags = spec.readonly ? ['--read-only'] : [];
  return [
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

function flattenBindTargets(bindTargets: readonly SidecarBindTarget[]): string[] {
  const args: string[] = [];
  for (const target of bindTargets) {
    args.push(target.readonly ? 'ro' : 'rw', target.path);
  }
  return args;
}
