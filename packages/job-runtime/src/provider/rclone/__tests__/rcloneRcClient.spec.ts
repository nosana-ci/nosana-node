import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  postRcloneRc,
  waitForRcloneReady,
  waitForVfsFlush,
  type FlushProgress,
} from '../rcloneRcClient.js';

describe('rcloneRcClient', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startFakeRcServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rclone-rc-test-'));
    const socketPath = path.join(dir, 'rclone.sock');
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true });
    });
    return socketPath;
  }

  it('posts JSON requests over unix socket and parses response', async () => {
    const socketPath = await startFakeRcServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ endpoint: req.url, diskCache: { uploadsInProgress: 0 } }));
    });

    const result = await postRcloneRc<{ endpoint: string }>(socketPath, '/vfs/stats');
    expect(result.endpoint).toBe('/vfs/stats');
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

  it('keeps waiting past stallTimeoutMs while upload bytes keep advancing, then drains', async () => {
    let vfsPolls = 0;
    const progressEvents: FlushProgress[] = [];
    const socketPath = await startFakeRcServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/vfs/stats') {
        vfsPolls += 1;
        const inProgress = vfsPolls < 5 ? 1 : 0;
        res.end(JSON.stringify({ diskCache: { uploadsInProgress: inProgress, uploadsQueued: 0 } }));
        return;
      }
      res.end(JSON.stringify({ bytes: vfsPolls * 1024 * 1024, speed: 50 * 1024 * 1024 }));
    });

    // Total wait (4 * 30ms = 120ms) exceeds stallTimeoutMs (75ms), proving progress resets the stall timer.
    const result = await waitForVfsFlush(socketPath, {
      stallTimeoutMs: 75,
      maxWaitMs: 2_000,
      pollIntervalMs: 30,
      onProgress: (p) => progressEvents.push(p),
    });

    expect(result).toEqual({
      flushed: true,
      reason: 'drained',
      erroredFiles: 0,
      outOfSpace: false,
    });
    expect(progressEvents.length).toBe(4);
  });

  it('returns stalled when pending uploads make no byte progress for stallTimeoutMs', async () => {
    const socketPath = await startFakeRcServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/vfs/stats') {
        res.end(
          JSON.stringify({
            diskCache: {
              uploadsInProgress: 1,
              uploadsQueued: 0,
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
      stallTimeoutMs: 60,
      maxWaitMs: 2_000,
      pollIntervalMs: 15,
    });

    expect(result).toEqual({
      flushed: false,
      reason: 'stalled',
      erroredFiles: 1,
      outOfSpace: true,
    });
  });

  it('returns unreachable when socket cannot be contacted during flush', async () => {
    const result = await waitForVfsFlush('/tmp/non-existent-rclone-test.sock', {
      stallTimeoutMs: 100,
      maxWaitMs: 200,
      pollIntervalMs: 20,
    });
    expect(result).toEqual({
      flushed: false,
      reason: 'unreachable',
      erroredFiles: 0,
      outOfSpace: false,
    });
  });
});
