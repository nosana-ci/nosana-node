import http from 'node:http';
import { describeError } from '@nosana/common';

import { abortError, sleep } from '../../utils/abort.js';
import type { RcloneRcAuth } from './rcloneConfig.js';

const DEFAULT_RC_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const REMOTE_PROBE_TIMEOUT_MS = 15_000;

export type VfsDiskCacheStats = {
  uploadsInProgress: number;
  uploadsQueued: number;
  erroredFiles: number;
  bytesUsed: number;
  outOfSpace: boolean;
};

export type VfsStatsResponse = {
  inUse?: number;
  diskCache?: Partial<VfsDiskCacheStats>;
};

export type CoreStatsResponse = {
  bytes?: number;
  speed?: number;
  errors?: number;
  lastError?: string;
  fatalError?: boolean;
};

export type VfsQueueItem = {
  id?: number;
  name?: string;
  uploading?: boolean;
  expiry?: number;
};

type VfsQueueResponse = {
  queue?: VfsQueueItem[];
};

export type FlushSnapshot = {
  uploadsInProgress: number;
  uploadsQueued: number;
  erroredFiles: number;
  outOfSpace: boolean;
  bytesTransferred: number;
  speedBytesPerSec: number;
  errors: number;
  lastError?: string;
  fatalError: boolean;
};

export type RcloneRcRequestOptions = {
  timeoutMs?: number;
  auth?: RcloneRcAuth;
  signal?: AbortSignal;
};

/** Sends a JSON POST to rclone's remote-control HTTP API over a unix socket. */
export function postRcloneRc<T>(
  socketPath: string,
  endpoint: string,
  body: Record<string, unknown> = {},
  options: RcloneRcRequestOptions | number = {},
): Promise<T> {
  const opts = normalizeRequestOptions(options);
  if (opts.signal?.aborted) return Promise.reject(abortError(opts.signal));

  return new Promise<T>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    };
    if (opts.auth) {
      const encoded = Buffer.from(`${opts.auth.user}:${opts.auth.pass}`).toString('base64');
      headers.Authorization = `Basic ${encoded}`;
    }

    const req = http.request(
      {
        socketPath,
        agent: false,
        path: endpoint,
        method: 'POST',
        timeout: opts.timeoutMs,
        headers,
      },
      (res) => handleRcResponse<T>(res, endpoint, resolve, reject),
    );

    const signal = opts.signal;
    const onAbort = () => {
      if (signal) req.destroy(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => signal?.removeEventListener('abort', onAbort));
    req.on('timeout', () => req.destroy(new Error(`rclone rc ${endpoint} timed out`)));
    req.on('error', reject);
    req.end(payload);
  });
}

/** Polls `/vfs/stats` until the rclone FUSE mount is up or the sidecar fails. */
export async function waitForRcloneReady(
  socketPath: string,
  options: {
    timeoutMs: number;
    pollIntervalMs?: number;
    auth?: RcloneRcAuth;
    signal?: AbortSignal;
    assertAlive?: () => Promise<void>;
  },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw abortError(options.signal);
    if (options.assertAlive) await options.assertAlive();

    try {
      await postRcloneRc<VfsStatsResponse>(socketPath, '/vfs/stats', {}, {
        auth: options.auth,
        signal: options.signal,
      });
      return;
    } catch (error) {
      if (options.signal?.aborted) throw abortError(options.signal);
      void error;
      const waitMs = Math.min(pollMs, Math.max(deadline - Date.now(), 0));
      if (waitMs > 0) await sleep(waitMs, options.signal);
    }
  }

  throw new Error('Timed out waiting for rclone mount');
}

/**
 * Verifies that credentials, endpoint, and bucket are reachable immediately after
 * mount startup. Treats rclone's virtual-prefix "directory not found" as reachable
 * (the prefix simply has no objects yet), while surfacing auth, bucket, and network errors.
 */
export async function probeRcloneRemote(
  socketPath: string,
  remotePath: string,
  options: RcloneRcRequestOptions = {},
): Promise<void> {
  try {
    await postRcloneRc<Record<string, unknown>>(
      socketPath,
      '/operations/list',
      {
        fs: `remote:${remotePath}`,
        remote: '',
        opt: { recurse: false, noModTime: true, noMimeType: true },
      },
      {
        timeoutMs: options.timeoutMs ?? REMOTE_PROBE_TIMEOUT_MS,
        auth: options.auth,
        signal: options.signal,
      },
    );
  } catch (error) {
    if (options.signal?.aborted) throw abortError(options.signal);
    const message = describeError(error);
    if (/directory not found/i.test(message) && !/NoSuchBucket/i.test(message)) {
      return;
    }
    throw error;
  }
}

/** Reads the raw VFS writeback queue entries from rclone's `/vfs/queue` endpoint. */
export async function readVfsQueue(
  socketPath: string,
  auth?: RcloneRcAuth,
): Promise<VfsQueueItem[]> {
  const response = await postRcloneRc<VfsQueueResponse>(
    socketPath,
    '/vfs/queue',
    {},
    { auth },
  ).catch(() => undefined);
  return Array.isArray(response?.queue) ? response.queue : [];
}

/** Returns deduplicated relative file paths currently queued or uploading in the VFS cache. */
export async function readPendingVfsFiles(
  socketPath: string,
  auth?: RcloneRcAuth,
): Promise<string[]> {
  return extractQueueFileNames(await readVfsQueue(socketPath, auth));
}

/**
 * Lists queued VFS uploads via `/vfs/queue`, expires each item's write-back
 * delay immediately via `/vfs/queue-set-expiry`, and returns the queued file names.
 */
export async function triggerImmediateVfsFlush(
  socketPath: string,
  auth?: RcloneRcAuth,
): Promise<string[]> {
  const items = await readVfsQueue(socketPath, auth);
  await expireQueueItems(
    socketPath,
    items.filter((item): item is VfsQueueItem & { id: number } => typeof item.id === 'number'),
    auth,
  );
  return extractQueueFileNames(items);
}

/**
 * Re-expires only non-uploading items waiting on a positive backoff delay in
 * `/vfs/queue`, ensuring transient failures get actively retried during a flush
 * stall without interrupting transfers already in flight.
 */
export async function retryDelayedVfsUploads(
  socketPath: string,
  auth?: RcloneRcAuth,
): Promise<string[]> {
  const items = await readVfsQueue(socketPath, auth);
  const delayed = items.filter(
    (item): item is VfsQueueItem & { id: number } =>
      typeof item.id === 'number' &&
      item.uploading !== true &&
      typeof item.expiry === 'number' &&
      item.expiry > 0,
  );
  await expireQueueItems(socketPath, delayed, auth);
  return extractQueueFileNames(items);
}

async function expireQueueItems(
  socketPath: string,
  items: ReadonlyArray<{ id: number }>,
  auth?: RcloneRcAuth,
): Promise<void> {
  if (items.length === 0) return;
  await Promise.allSettled(
    items.map((item) =>
      postRcloneRc<Record<string, unknown>>(
        socketPath,
        '/vfs/queue-set-expiry',
        { id: item.id, expiry: -1_000_000_000, relative: false },
        { auth },
      ),
    ),
  );
}

function extractQueueFileNames(items: readonly VfsQueueItem[]): string[] {
  const names = new Set<string>();
  for (const item of items) {
    if (typeof item.name === 'string' && item.name.trim()) {
      names.add(item.name.trim());
    }
  }
  return [...names];
}

/** Reads combined VFS cache and core transfer stats over the rclone RC socket. */
export async function readVfsFlushSnapshot(
  socketPath: string,
  auth?: RcloneRcAuth,
): Promise<FlushSnapshot | undefined> {
  let vfs: VfsStatsResponse;
  try {
    vfs = await postRcloneRc<VfsStatsResponse>(socketPath, '/vfs/stats', {}, { auth });
  } catch {
    return undefined;
  }
  const core = await postRcloneRc<CoreStatsResponse>(
    socketPath,
    '/core/stats',
    {},
    { auth },
  ).catch(() => ({} as CoreStatsResponse));
  return {
    uploadsInProgress: vfs.diskCache?.uploadsInProgress ?? 0,
    uploadsQueued: vfs.diskCache?.uploadsQueued ?? 0,
    erroredFiles: vfs.diskCache?.erroredFiles ?? 0,
    outOfSpace: vfs.diskCache?.outOfSpace === true,
    bytesTransferred: core.bytes ?? 0,
    speedBytesPerSec: core.speed ?? 0,
    errors: core.errors ?? 0,
    lastError:
      typeof core.lastError === 'string' && core.lastError.trim()
        ? core.lastError.trim()
        : undefined,
    fatalError: core.fatalError === true,
  };
}

function normalizeRequestOptions(
  options: RcloneRcRequestOptions | number,
): Required<Pick<RcloneRcRequestOptions, 'timeoutMs'>> & Omit<RcloneRcRequestOptions, 'timeoutMs'> {
  if (typeof options === 'number') {
    return { timeoutMs: options };
  }
  return {
    timeoutMs: options.timeoutMs ?? DEFAULT_RC_REQUEST_TIMEOUT_MS,
    auth: options.auth,
    signal: options.signal,
  };
}

function handleRcResponse<T>(
  res: http.IncomingMessage,
  endpoint: string,
  resolve: (value: T) => void,
  reject: (reason?: unknown) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    if ((res.statusCode ?? 500) >= 400) {
      const detail = extractRcErrorMessage(text);
      reject(new Error(`rclone rc ${endpoint} failed (${res.statusCode}): ${detail}`));
      return;
    }
    try {
      resolve((text ? JSON.parse(text) : {}) as T);
    } catch (error) {
      reject(error);
    }
  });
}

function extractRcErrorMessage(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return 'empty error response';
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    // Plain-text RC error body; fall through.
  }
  return trimmed;
}
