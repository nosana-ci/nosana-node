import http from 'node:http';

const DEFAULT_RC_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 250;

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
 * Waits for rclone's VFS writeback queue to drain so dirty writes reach object
 * storage before unmount. Returns `true` when drained cleanly, `false` on
 * timeout or unreachable socket.
 */
export async function waitForVfsFlush(
  socketPath: string,
  options: { timeoutMs: number; pollIntervalMs?: number },
): Promise<boolean> {
  const deadline = Date.now() + options.timeoutMs;
  const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  while (Date.now() < deadline) {
    try {
      const stats = await postRcloneRc<VfsStatsResponse>(socketPath, '/vfs/stats');
      const inProgress = stats.diskCache?.uploadsInProgress ?? 0;
      const queued = stats.diskCache?.uploadsQueued ?? 0;
      if (inProgress === 0 && queued === 0) return true;
    } catch {
      return false;
    }
    await delay(Math.min(pollMs, Math.max(deadline - Date.now(), 0)));
  }

  return false;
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
