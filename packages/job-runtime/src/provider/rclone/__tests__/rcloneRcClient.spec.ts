import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { waitForVfsFlush, type FlushProgress } from '../rcloneFlush.js';
import {
  postRcloneRc,
  probeRcloneRemote,
  waitForRcloneReady,
} from '../rcloneRcClient.js';

const RC_AUTH = { user: 'nosana', pass: 'rc-secret-pass' };
const EXPECTED_AUTH_HEADER = `Basic ${Buffer.from(`${RC_AUTH.user}:${RC_AUTH.pass}`).toString('base64')}`;

describe('rcloneRcClient and rcloneFlush', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop();
      if (cleanup) await cleanup();
    }
  });

  async function startFakeRcServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
    options: { requireAuth?: boolean } = {},
  ): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rclone-rc-test-'));
    const socketPath = path.join(dir, 'rclone.sock');
    const server = http.createServer((req, res) => {
      if (options.requireAuth && req.headers.authorization !== EXPECTED_AUTH_HEADER) {
        res.writeHead(401);
        res.end('Unauthorized');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true });
    });
    return socketPath;
  }

  it('posts JSON requests with Basic Auth over unix socket and supports AbortSignal', async () => {
    const socketPath = await startFakeRcServer(
      (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ endpoint: req.url, diskCache: { uploadsInProgress: 0 } }));
      },
      { requireAuth: true },
    );

    const result = await postRcloneRc<{ endpoint: string }>(
      socketPath,
      '/vfs/stats',
      {},
      { auth: RC_AUTH },
    );
    expect(result.endpoint).toBe('/vfs/stats');

    const controller = new AbortController();
    controller.abort('cancelled');
    await expect(
      postRcloneRc(socketPath, '/vfs/stats', {}, { auth: RC_AUTH, signal: controller.signal }),
    ).rejects.toThrow(/aborted: cancelled/);
  });

  it('waits until rclone RC starts answering vfs/stats', async () => {
    let calls = 0;
    const socketPath = await startFakeRcServer((_req, res) => {
      calls += 1;
      if (calls < 2) {
        res.writeHead(503);
        res.end('starting');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ diskCache: { uploadsInProgress: 0, uploadsQueued: 0 } }));
    });

    await waitForRcloneReady(socketPath, { timeoutMs: 2_000, pollIntervalMs: 20 });
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('probeRcloneRemote allows empty prefix directory-not-found but rejects auth and NoSuchBucket errors', async () => {
    const okSocket = await startFakeRcServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'directory not found' }));
    });
    await expect(probeRcloneRemote(okSocket, 'my-bucket/new-prefix')).resolves.toBeUndefined();

    const deniedSocket = await startFakeRcServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'AccessDenied: Access Denied',
          input: { fs: 'remote:my-bucket' },
          path: 'operations/list',
          status: 500,
        }),
      );
    });
    await expect(probeRcloneRemote(deniedSocket, 'my-bucket')).rejects.toThrow(
      /^rclone rc \/operations\/list failed \(500\): AccessDenied: Access Denied$/,
    );

    const missingBucketSocket = await startFakeRcServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'NoSuchBucket: directory not found' }));
    });
    await expect(probeRcloneRemote(missingBucketSocket, 'missing')).rejects.toThrow(/NoSuchBucket/);

    await expect(
      waitForRcloneReady('/tmp/secret-host-dir/rclone.sock', {
        timeoutMs: 30,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow(/^Timed out waiting for rclone mount$/);
  });

  it('expires queued items by id via /vfs/queue + /vfs/queue-set-expiry and keeps waiting while bytes advance', async () => {
    let vfsPolls = 0;
    const expiredIds: number[] = [];
    const progressEvents: FlushProgress[] = [];
    const socketPath = await startFakeRcServer(
      (req, res, body) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/vfs/queue') {
          res.end(JSON.stringify({ queue: [{ id: 7 }, { id: 8 }] }));
          return;
        }
        if (req.url === '/vfs/queue-set-expiry') {
          const parsed = JSON.parse(body) as { id?: number };
          if (typeof parsed.id === 'number') expiredIds.push(parsed.id);
          res.end('{}');
          return;
        }
        if (req.url === '/vfs/stats') {
          vfsPolls += 1;
          const inProgress = vfsPolls < 6 ? 1 : 0;
          res.end(
            JSON.stringify({ diskCache: { uploadsInProgress: inProgress, uploadsQueued: 0 } }),
          );
          return;
        }
        res.end(JSON.stringify({ bytes: vfsPolls * 1024 * 1024, speed: 50 * 1024 * 1024 }));
      },
      { requireAuth: true },
    );

    const result = await waitForVfsFlush(socketPath, {
      auth: RC_AUTH,
      stallTimeoutMs: 75,
      maxWaitMs: 2_000,
      pollIntervalMs: 30,
      onProgress: (p) => progressEvents.push(p),
    });

    expect(expiredIds.sort()).toEqual([7, 8]);
    expect(result).toEqual({
      flushed: true,
      reason: 'drained',
      erroredFiles: 0,
      outOfSpace: false,
      bytesTransferred: 6 * 1024 * 1024,
    });
    expect(progressEvents.length).toBe(4);
  });

  it('ignores stale pre-flush /core/stats errors and lets queued uploads finish draining', async () => {
    let vfsPolls = 0;
    const socketPath = await startFakeRcServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/vfs/stats') {
        vfsPolls += 1;
        const queued = vfsPolls < 5 ? 1 : 0;
        res.end(JSON.stringify({ diskCache: { uploadsInProgress: 0, uploadsQueued: queued } }));
        return;
      }
      // Cumulative error from earlier in the job (errors count never increases during flush).
      res.end(
        JSON.stringify({
          bytes: 0,
          speed: 0,
          errors: 1,
          lastError: 'InvalidAccessKeyId: stale pre-flush error',
        }),
      );
    });

    const result = await waitForVfsFlush(socketPath, {
      stallTimeoutMs: 5_000,
      permanentErrorGraceMs: 20,
      pollIntervalMs: 15,
    });

    expect(result).toEqual({
      flushed: true,
      reason: 'drained',
      erroredFiles: 0,
      outOfSpace: false,
      bytesTransferred: 0,
    });
  });

  it('aborts early with permanent_error when a NEW fatal bucket error occurs during flush', async () => {
    let corePolls = 0;
    const socketPath = await startFakeRcServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/vfs/stats') {
        res.end(JSON.stringify({ diskCache: { uploadsInProgress: 0, uploadsQueued: 1 } }));
        return;
      }
      corePolls += 1;
      res.end(
        JSON.stringify({
          bytes: 0,
          speed: 0,
          errors: corePolls > 1 ? 1 : 0,
          lastError: corePolls > 1 ? 'InvalidAccessKeyId: bad key' : '',
        }),
      );
    });

    const result = await waitForVfsFlush(socketPath, {
      stallTimeoutMs: 5_000,
      permanentErrorGraceMs: 40,
      pollIntervalMs: 15,
    });

    expect(result).toEqual({
      flushed: false,
      reason: 'permanent_error',
      erroredFiles: 0,
      outOfSpace: false,
      bytesTransferred: 0,
      lastError: 'InvalidAccessKeyId: bad key',
    });
  });

  it('tolerates transient RC poll failures and finishes draining once RC recovers', async () => {
    let vfsPolls = 0;
    const socketPath = await startFakeRcServer((req, res) => {
      if (req.url === '/vfs/stats') {
        vfsPolls += 1;
        // Poll 1 is baseline, polls 2-3 fail transiently, poll 4 drains.
        if (vfsPolls === 2 || vfsPolls === 3) {
          res.writeHead(503);
          res.end('busy');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ diskCache: { uploadsInProgress: 0, uploadsQueued: 0 } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ bytes: 2048, speed: 0 }));
    });

    const result = await waitForVfsFlush(socketPath, {
      pollIntervalMs: 15,
      maxUnreachablePolls: 4,
    });

    expect(result).toEqual({
      flushed: true,
      reason: 'drained',
      erroredFiles: 0,
      outOfSpace: false,
      bytesTransferred: 2048,
    });
  });

  it('marks flushed false with drained_with_errors when queue empties after errored uploads', async () => {
    const socketPath = await startFakeRcServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/vfs/stats') {
        res.end(
          JSON.stringify({
            diskCache: { uploadsInProgress: 0, uploadsQueued: 0, erroredFiles: 2 },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ bytes: 0, speed: 0, lastError: '503 SlowDown' }));
    });

    const result = await waitForVfsFlush(socketPath, { pollIntervalMs: 15 });

    expect(result).toEqual({
      flushed: false,
      reason: 'drained_with_errors',
      erroredFiles: 2,
      outOfSpace: false,
      bytesTransferred: 0,
      lastError: '503 SlowDown',
    });
  });

  it('returns stalled with pendingFiles from /vfs/queue and re-kicks only delayed non-uploading items', async () => {
    const expiredIds: number[] = [];
    let queueReads = 0;
    const socketPath = await startFakeRcServer((req, res, body) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/vfs/queue') {
        queueReads += 1;
        res.end(
          JSON.stringify({
            queue: [
              { id: 1, name: 'checkpoints/epoch-3.pt', uploading: true, expiry: -5 },
              { id: 2, name: 'metrics.json', uploading: false, expiry: 30 },
            ],
          }),
        );
        return;
      }
      if (req.url === '/vfs/queue-set-expiry') {
        const parsed = JSON.parse(body) as { id?: number };
        if (typeof parsed.id === 'number') expiredIds.push(parsed.id);
        res.end('{}');
        return;
      }
      if (req.url === '/vfs/stats') {
        res.end(
          JSON.stringify({
            diskCache: {
              uploadsInProgress: 1,
              uploadsQueued: 1,
              erroredFiles: 1,
              outOfSpace: true,
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ bytes: 1024, speed: 0 }));
    });

    const result = await waitForVfsFlush(socketPath, {
      stallTimeoutMs: 70,
      retryKickIntervalMs: 25,
      maxWaitMs: 2_000,
      pollIntervalMs: 15,
    });

    // Initial flush expired both (1, 2); subsequent mid-stall retry kicks only expired delayed item 2.
    expect(expiredIds.slice(0, 2).sort()).toEqual([1, 2]);
    expect(expiredIds.slice(2).length).toBeGreaterThanOrEqual(1);
    expect(expiredIds.slice(2).every((id) => id === 2)).toBe(true);
    expect(queueReads).toBeGreaterThanOrEqual(3);
    expect(result).toEqual({
      flushed: false,
      reason: 'stalled',
      erroredFiles: 1,
      outOfSpace: true,
      bytesTransferred: 1024,
      pendingFiles: ['checkpoints/epoch-3.pt', 'metrics.json'],
    });
  });

  it('recovers and drains cleanly when a mid-stall retry kick re-triggers a delayed upload', async () => {
    let kicked = false;
    let queueCalls = 0;
    const socketPath = await startFakeRcServer((req, res, body) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/vfs/queue') {
        queueCalls += 1;
        res.end(
          JSON.stringify({
            queue: [{ id: 9, name: 'late.bin', uploading: false, expiry: 45 }],
          }),
        );
        return;
      }
      if (req.url === '/vfs/queue-set-expiry') {
        const parsed = JSON.parse(body) as { id?: number };
        // Second time item 9 is expired is the mid-stall retry kick.
        if (parsed.id === 9 && queueCalls >= 2) kicked = true;
        res.end('{}');
        return;
      }
      if (req.url === '/vfs/stats') {
        res.end(
          JSON.stringify({
            diskCache: { uploadsInProgress: 0, uploadsQueued: kicked ? 0 : 1 },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ bytes: kicked ? 4096 : 0, speed: 0 }));
    });

    const result = await waitForVfsFlush(socketPath, {
      stallTimeoutMs: 500,
      retryKickIntervalMs: 25,
      pollIntervalMs: 15,
    });

    expect(kicked).toBe(true);
    expect(result).toEqual({
      flushed: true,
      reason: 'drained',
      erroredFiles: 0,
      outOfSpace: false,
      bytesTransferred: 4096,
    });
  });

  it('returns unreachable immediately when isAlive reports the sidecar died', async () => {
    const result = await waitForVfsFlush('/tmp/non-existent-rclone-test.sock', {
      stallTimeoutMs: 1_000,
      maxWaitMs: 2_000,
      pollIntervalMs: 20,
      maxUnreachablePolls: 5,
      isAlive: async () => false,
    });
    expect(result).toEqual({
      flushed: false,
      reason: 'unreachable',
      erroredFiles: 0,
      outOfSpace: false,
      bytesTransferred: 0,
    });
  });
});
