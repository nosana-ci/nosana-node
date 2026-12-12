import http from 'node:http';

const DEFAULT_RC_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_FLUSH_POLL_MS = 500;
const DEFAULT_STALL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_FLUSH_WAIT_MS = 30 * 60_000;

export type VfsDiskCacheStats = {
  uploadsInProgress: number;
  uploadsQueued: number;
  erroredFiles: number;
  bytesUsed: number;
  outOfSpace: boolean;
};

export type VfsStatsResponse = {
  diskCache?: Partial<VfsDiskCacheStats>;
};

export type CoreStatsResponse = {
  bytes?: number;
  speed?: number;
};

export type FlushProgress = {
  uploadsInProgress: number;
  uploadsQueued: number;
  erroredFiles: number;
  outOfSpace: boolean;
  bytesTransferred: number;
  speedBytesPerSec: number;
};

export type VfsFlushResult = {
  flushed: boolean;
  reason: 'drained' | 'stalled' | 'max_wait' | 'unreachable';
  erroredFiles: number;
  outOfSpace: boolean;
};

export type WaitForVfsFlushOptions = {
  /** Stop waiting if bytes uploaded and queue size make no progress for this long. */
  stallTimeoutMs?: number;
  /** Hard ceiling even if uploads keep trickling. */
  maxWaitMs?: number;
  pollIntervalMs?: number;
  onProgress?: (progress: FlushProgress) => void;
};

/** Sends a JSON POST to rclone's remote-control HTTP API over a unix socket. */
export function postRcloneRc<T>(
  socketPath: string,
  endpoint: string,
  body: Record<string, unknown> = {},
  timeoutMs = DEFAULT_RC_REQUEST_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        path: endpoint,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 500) >= 400) {
            return reject(
              new Error(`rclone rc ${endpoint} failed (${res.statusCode}): ${text.trim()}`),
            );
          }
          try {
            resolve((text ? JSON.parse(text) : {}) as T);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`rclone rc ${endpoint} timed out`)));
    req.on('error', reject);
    req.end(payload);
  });
}

/** Polls `vfs/stats` until the rclone FUSE mount is up or the sidecar fails. */
export async function waitForRcloneReady(
  socketPath: string,
  options: {
    timeoutMs: number;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    assertAlive?: () => Promise<void>;
  },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (options.assertAlive) await options.assertAlive();

    try {
      await postRcloneRc<VfsStatsResponse>(socketPath, '/vfs/stats');
      return;
    } catch {
      await delay(Math.min(pollMs, Math.max(deadline - Date.now(), 0)), options.signal);
    }
  }

  throw new Error(`Timed out waiting for rclone mount at ${socketPath}`);
}

/**
 * Passively waits for rclone's VFS writeback queue to drain after user job
 * containers have stopped. Keeps waiting as long as upload bytes or remaining
 * queue count advance, timing out only when stalled or at `maxWaitMs`.
 */
export async function waitForVfsFlush(
  socketPath: string,
  options: WaitForVfsFlushOptions = {},
): Promise<VfsFlushResult> {
  const { stallTimeoutMs, maxWaitMs, pollMs } = resolveFlushOptions(options);
  const hardDeadline = Date.now() + maxWaitMs;
  const tracker = createFlushTracker(Date.now());

  while (Date.now() < hardDeadline) {
    const sample = await readFlushProgress(socketPath);
    if (!sample) {
      return { flushed: false, reason: 'unreachable', erroredFiles: 0, outOfSpace: false };
    }
    tracker.lastSample = sample;

    const remaining = sample.uploadsInProgress + sample.uploadsQueued;
    if (remaining === 0) {
      return flushOutcome(true, 'drained', sample);
    }

    const now = Date.now();
    updateFlushTracker(tracker, sample.bytesTransferred, remaining, now);
    options.onProgress?.(sample);

    if (now - tracker.lastProgressAt >= stallTimeoutMs) {
      return flushOutcome(false, 'stalled', sample);
    }
    await delay(Math.min(pollMs, Math.max(hardDeadline - now, 0)));
  }

  return flushOutcome(false, 'max_wait', tracker.lastSample);
}

function resolveFlushOptions(options: WaitForVfsFlushOptions) {
  return {
    stallTimeoutMs: options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS,
    maxWaitMs: options.maxWaitMs ?? DEFAULT_MAX_FLUSH_WAIT_MS,
    pollMs: options.pollIntervalMs ?? DEFAULT_FLUSH_POLL_MS,
  };
}

function createFlushTracker(now: number) {
  return {
    lastProgressAt: now,
    lastBytes: -1,
    lastRemaining: Number.POSITIVE_INFINITY,
    lastSample: {
      uploadsInProgress: 0,
      uploadsQueued: 0,
      erroredFiles: 0,
      outOfSpace: false,
      bytesTransferred: 0,
      speedBytesPerSec: 0,
    } as FlushProgress,
  };
}

function updateFlushTracker(
  tracker: ReturnType<typeof createFlushTracker>,
  bytesTransferred: number,
  remaining: number,
  now: number,
): void {
  if (bytesTransferred > tracker.lastBytes || remaining < tracker.lastRemaining) {
    tracker.lastProgressAt = now;
    tracker.lastBytes = bytesTransferred;
    tracker.lastRemaining = remaining;
  }
}

async function readFlushProgress(socketPath: string): Promise<FlushProgress | undefined> {
  let vfs: VfsStatsResponse;
  try {
    vfs = await postRcloneRc<VfsStatsResponse>(socketPath, '/vfs/stats');
  } catch {
    return undefined;
  }
  const core = await postRcloneRc<CoreStatsResponse>(socketPath, '/core/stats').catch(
    () => ({} as CoreStatsResponse),
  );
  return {
    uploadsInProgress: vfs.diskCache?.uploadsInProgress ?? 0,
    uploadsQueued: vfs.diskCache?.uploadsQueued ?? 0,
    erroredFiles: vfs.diskCache?.erroredFiles ?? 0,
    outOfSpace: vfs.diskCache?.outOfSpace === true,
    bytesTransferred: core.bytes ?? 0,
    speedBytesPerSec: core.speed ?? 0,
  };
}

function flushOutcome(
  flushed: boolean,
  reason: VfsFlushResult['reason'],
  sample: FlushProgress,
): VfsFlushResult {
  return {
    flushed,
    reason,
    erroredFiles: sample.erroredFiles,
    outOfSpace: sample.outOfSpace,
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
