import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { postRcloneRc, waitForRcloneReady, waitForVfsFlush } from '../rcloneRcClient.js';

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

  it('waits until uploadsInProgress and uploadsQueued both reach zero', async () => {
    let calls = 0;
    const socketPath = await startFakeRcServer((_req, res) => {
      calls += 1;
      const inProgress = calls < 3 ? 1 : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          diskCache: { uploadsInProgress: inProgress, uploadsQueued: 0 },
        }),
      );
    });

    const flushed = await waitForVfsFlush(socketPath, { timeoutMs: 2_000, pollIntervalMs: 20 });
    expect(flushed).toBe(true);
    expect(calls).toBe(3);
  });

  it('returns false when socket is unreachable during flush', async () => {
    const flushed = await waitForVfsFlush('/tmp/non-existent-rclone-test.sock', {
      timeoutMs: 200,
      pollIntervalMs: 20,
    });
    expect(flushed).toBe(false);
  });
});
