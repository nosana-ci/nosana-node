import { sleep } from '../../utils/abort.js';
import type {
  RcloneRcAuth,
  VfsFlushFailureReason,
  VfsFlushResult,
} from './rcloneConfig.js';
import { isFatalBucketError } from './rcloneErrors.js';
import {
  readPendingVfsFiles,
  readVfsFlushSnapshot,
  retryDelayedVfsUploads,
  triggerImmediateVfsFlush,
  type FlushSnapshot,
} from './rcloneRcClient.js';

const DEFAULT_FLUSH_POLL_MS = 500;
const DEFAULT_STALL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_FLUSH_WAIT_MS = 30 * 60_000;
const DEFAULT_MAX_UNREACHABLE_POLLS = 5;
const DEFAULT_PERMANENT_ERROR_GRACE_MS = 5_000;
const DEFAULT_RETRY_KICK_INTERVAL_MS = 15_000;
const OUT_OF_SPACE_RECLAIM_COOLDOWN_MS = 15_000;

export type FlushProgress = {
  uploadsInProgress: number;
  uploadsQueued: number;
  erroredFiles: number;
  outOfSpace: boolean;
  bytesTransferred: number;
  speedBytesPerSec: number;
};

export type WaitForVfsFlushOptions = {
  /** Stop waiting if bytes uploaded and queue size make no progress for this long. */
  stallTimeoutMs?: number;
  /** Hard ceiling even if uploads keep trickling. */
  maxWaitMs?: number;
  pollIntervalMs?: number;
  /** Consecutive RC poll failures tolerated before declaring the sidecar unreachable. */
  maxUnreachablePolls?: number;
  /** Grace window before aborting early on a new fatal bucket/auth error with no progress. */
  permanentErrorGraceMs?: number;
  /** Interval while stalled at which delayed non-uploading queue items are re-expired to retry. */
  retryKickIntervalMs?: number;
  auth?: RcloneRcAuth;
  /** Optional liveness check so a dead sidecar fails immediately instead of retrying RC polls. */
  isAlive?: () => Promise<boolean>;
  /** Optional hook to trigger reactive disk reclamation if `outOfSpace` occurs during flush. */
  onOutOfSpace?: () => Promise<void>;
  onProgress?: (progress: FlushProgress) => void;
};

type FlushTracker = {
  lastProgressAt: number;
  lastRetryKickAt: number;
  lastBytes: number;
  lastRemaining: number;
  unreachableStreak: number;
  permanentErrorSince?: number;
  baselineErrors: number;
  lastOutOfSpaceReclaimAt: number;
  lastPendingFiles: string[];
  lastSample: FlushSnapshot;
};

/**
 * Waits for rclone's VFS writeback queue to drain after user job containers
 * have stopped. Expires queued write-back delays immediately, re-kicks delayed
 * backoff items while stalled so transient S3 blips retry before timing out,
 * tolerates transient RC poll errors, ignores stale pre-flush `/core/stats`
 * errors, and captures unuploaded file names when a flush cannot complete.
 */
export async function waitForVfsFlush(
  socketPath: string,
  options: WaitForVfsFlushOptions = {},
): Promise<VfsFlushResult> {
  const cfg = resolveFlushOptions(options);
  const hardDeadline = Date.now() + cfg.maxWaitMs;
  const baseline = await readVfsFlushSnapshot(socketPath, options.auth);
  const tracker = createFlushTracker(Date.now(), baseline);
  tracker.lastPendingFiles = await triggerImmediateVfsFlush(socketPath, options.auth);

  while (Date.now() < hardDeadline) {
    const sample = await readVfsFlushSnapshot(socketPath, options.auth);
    if (!sample) {
      const unreachable = await handleUnreachablePoll(tracker, cfg, options.isAlive);
      if (unreachable) return unreachable;
      await sleepRemaining(cfg.pollMs, hardDeadline);
      continue;
    }

    tracker.unreachableStreak = 0;
    tracker.lastSample = sample;

    const remaining = sample.uploadsInProgress + sample.uploadsQueued;
    if (remaining === 0) {
      return drainedOutcome(sample, tracker);
    }

    const now = Date.now();
    await handleFlushTickSideEffects({ socketPath, tracker, cfg, sample, now, options });
    updateFlushTracker(tracker, sample, remaining, now);
    options.onProgress?.(sample);

    const terminalReason = checkFlushStopReason(tracker, cfg, now);
    if (terminalReason) {
      const pending = await resolvePendingFiles(socketPath, tracker, options.auth);
      return buildFailureOutcome(terminalReason, tracker.lastSample, pending);
    }

    await sleepRemaining(cfg.pollMs, hardDeadline);
  }

  const pending = await resolvePendingFiles(socketPath, tracker, options.auth);
  return buildFailureOutcome('max_wait', tracker.lastSample, pending);
}

/** Formats a human-readable progress line for live job logs during VFS flush. */
export function formatFlushProgress(
  volumeName: string,
  progress: FlushProgress,
): string {
  const remaining = progress.uploadsInProgress + progress.uploadsQueued;
  const mb = (progress.bytesTransferred / (1024 * 1024)).toFixed(1);
  const speedMb = (progress.speedBytesPerSec / (1024 * 1024)).toFixed(1);
  return `Flushing cloud volume "${volumeName}": ${remaining} upload(s) remaining (${mb} MiB transferred, ${speedMb} MiB/s)`;
}

function resolveFlushOptions(options: WaitForVfsFlushOptions) {
  return {
    stallTimeoutMs: options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS,
    maxWaitMs: options.maxWaitMs ?? DEFAULT_MAX_FLUSH_WAIT_MS,
    pollMs: options.pollIntervalMs ?? DEFAULT_FLUSH_POLL_MS,
    maxUnreachablePolls: options.maxUnreachablePolls ?? DEFAULT_MAX_UNREACHABLE_POLLS,
    permanentErrorGraceMs: options.permanentErrorGraceMs ?? DEFAULT_PERMANENT_ERROR_GRACE_MS,
    retryKickIntervalMs: options.retryKickIntervalMs ?? DEFAULT_RETRY_KICK_INTERVAL_MS,
  };
}

function createFlushTracker(now: number, baseline?: FlushSnapshot): FlushTracker {
  return {
    lastProgressAt: now,
    lastRetryKickAt: now,
    lastBytes: -1,
    lastRemaining: Number.POSITIVE_INFINITY,
    unreachableStreak: 0,
    baselineErrors: baseline?.errors ?? 0,
    lastOutOfSpaceReclaimAt: 0,
    lastPendingFiles: [],
    lastSample: baseline ?? {
      uploadsInProgress: 0,
      uploadsQueued: 0,
      erroredFiles: 0,
      outOfSpace: false,
      bytesTransferred: 0,
      speedBytesPerSec: 0,
      errors: 0,
      fatalError: false,
    },
  };
}

async function handleUnreachablePoll(
  tracker: FlushTracker,
  cfg: ReturnType<typeof resolveFlushOptions>,
  isAlive?: () => Promise<boolean>,
): Promise<VfsFlushResult | undefined> {
  tracker.unreachableStreak += 1;
  if (isAlive && !(await isAlive().catch(() => true))) {
    return buildFailureOutcome('unreachable', tracker.lastSample, tracker.lastPendingFiles);
  }
  if (tracker.unreachableStreak >= cfg.maxUnreachablePolls) {
    return buildFailureOutcome('unreachable', tracker.lastSample, tracker.lastPendingFiles);
  }
  return undefined;
}

function drainedOutcome(sample: FlushSnapshot, tracker: FlushTracker): VfsFlushResult {
  const hasNewFatal = sample.errors > tracker.baselineErrors && sample.fatalError;
  if (sample.erroredFiles > 0 || hasNewFatal) {
    return buildFailureOutcome('drained_with_errors', sample, tracker.lastPendingFiles);
  }
  return {
    flushed: true,
    reason: 'drained',
    erroredFiles: 0,
    outOfSpace: sample.outOfSpace,
    bytesTransferred: sample.bytesTransferred,
  };
}

function updateFlushTracker(
  tracker: FlushTracker,
  sample: FlushSnapshot,
  remaining: number,
  now: number,
): void {
  const progressed =
    sample.bytesTransferred > tracker.lastBytes || remaining < tracker.lastRemaining;
  if (progressed) {
    tracker.lastProgressAt = now;
    tracker.lastRetryKickAt = now;
    tracker.lastBytes = sample.bytesTransferred;
    tracker.lastRemaining = remaining;
    tracker.permanentErrorSince = undefined;
    return;
  }

  // Only count errors that occurred after flush started; cumulative pre-flush
  // errors in /core/stats must not abort valid queued uploads.
  const hasNewError = sample.errors > tracker.baselineErrors;
  const isFatal =
    hasNewError &&
    (sample.fatalError ||
      (sample.lastError !== undefined && isFatalBucketError(sample.lastError)));
  if (isFatal) {
    tracker.permanentErrorSince ??= now;
  }
}

function checkFlushStopReason(
  tracker: FlushTracker,
  cfg: ReturnType<typeof resolveFlushOptions>,
  now: number,
): VfsFlushFailureReason | undefined {
  if (
    tracker.permanentErrorSince !== undefined &&
    now - tracker.permanentErrorSince >= cfg.permanentErrorGraceMs
  ) {
    return 'permanent_error';
  }
  if (now - tracker.lastProgressAt >= cfg.stallTimeoutMs) {
    return 'stalled';
  }
  return undefined;
}

async function handleFlushTickSideEffects(tick: {
  socketPath: string;
  tracker: FlushTracker;
  cfg: ReturnType<typeof resolveFlushOptions>;
  sample: FlushSnapshot;
  now: number;
  options: WaitForVfsFlushOptions;
}): Promise<void> {
  const { socketPath, tracker, cfg, sample, now, options } = tick;
  if (sample.outOfSpace && options.onOutOfSpace) {
    await maybeReclaimOnOutOfSpace(tracker, now, options.onOutOfSpace);
  }
  const stalledForRetry =
    cfg.retryKickIntervalMs > 0 &&
    now - tracker.lastProgressAt >= cfg.retryKickIntervalMs &&
    now - tracker.lastRetryKickAt >= cfg.retryKickIntervalMs;
  if (stalledForRetry) {
    tracker.lastRetryKickAt = now;
    const queued = await retryDelayedVfsUploads(socketPath, options.auth);
    if (queued.length > 0) tracker.lastPendingFiles = queued;
  }
}

async function resolvePendingFiles(
  socketPath: string,
  tracker: FlushTracker,
  auth?: RcloneRcAuth,
): Promise<string[]> {
  const current = await readPendingVfsFiles(socketPath, auth);
  return current.length > 0 ? current : tracker.lastPendingFiles;
}

async function maybeReclaimOnOutOfSpace(
  tracker: FlushTracker,
  now: number,
  onOutOfSpace: () => Promise<void>,
): Promise<void> {
  if (now - tracker.lastOutOfSpaceReclaimAt < OUT_OF_SPACE_RECLAIM_COOLDOWN_MS) {
    return;
  }
  tracker.lastOutOfSpaceReclaimAt = now;
  await onOutOfSpace().catch(() => undefined);
}

function buildFailureOutcome(
  reason: VfsFlushFailureReason,
  sample: FlushSnapshot,
  pendingFiles: string[] = [],
): VfsFlushResult {
  return {
    flushed: false,
    reason,
    erroredFiles: sample.erroredFiles,
    outOfSpace: sample.outOfSpace,
    bytesTransferred: sample.bytesTransferred,
    ...(pendingFiles.length > 0 ? { pendingFiles } : {}),
    ...(sample.lastError ? { lastError: sample.lastError } : {}),
  };
}

async function sleepRemaining(pollMs: number, hardDeadline: number): Promise<void> {
  const waitMs = Math.min(pollMs, Math.max(hardDeadline - Date.now(), 0));
  if (waitMs > 0) await sleep(waitMs);
}
