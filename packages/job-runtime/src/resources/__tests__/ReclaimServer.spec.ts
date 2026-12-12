import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReclaimServer } from '../reclaim/ReclaimServer.js';
import {
  RECLAIM_CONTAINER_SOCKET,
  withReclaimSocket,
} from '../reclaim/reclaimSocketSession.js';

function postUnix(
  socketPath: string,
  reqPath: string,
  body?: string,
  method = 'POST',
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method,
        agent: false,
        headers:
          body !== undefined
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
              }
            : {},
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            json: text ? JSON.parse(text) : undefined,
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('ReclaimServer', () => {
  let dir: string;
  let socketPath: string;
  let server: ReclaimServer | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reclaim-srv-'));
    socketPath = path.join(dir, 'reclaim.sock');
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('serves POST /reclaim with neededBytes and returns reclamation metrics', async () => {
    const onReclaim = vi.fn(async (neededBytes?: number) => ({
      ok: true,
      freedBytes: neededBytes ?? 0,
      evicted: 2,
      freeBytes: 30_000_000_000,
    }));
    server = new ReclaimServer(socketPath, onReclaim);
    await server.listen();

    expect(fs.existsSync(socketPath)).toBe(true);

    const res = await postUnix(
      socketPath,
      '/reclaim',
      JSON.stringify({ neededBytes: 5_000_000_000 }),
    );

    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      ok: true,
      freedBytes: 5_000_000_000,
      evicted: 2,
      freeBytes: 30_000_000_000,
    });
    expect(onReclaim).toHaveBeenCalledWith(5_000_000_000);
  });

  it('accepts an empty body and rejects invalid payloads or routes', async () => {
    const onReclaim = vi.fn(async () => ({
      ok: true,
      freedBytes: 0,
      evicted: 0,
      freeBytes: 100,
    }));
    server = new ReclaimServer(socketPath, onReclaim);
    await server.listen();

    const empty = await postUnix(socketPath, '/reclaim');
    expect(empty.status).toBe(200);
    expect(onReclaim).toHaveBeenCalledWith(undefined);

    const badJson = await postUnix(socketPath, '/reclaim', '{invalid');
    expect(badJson.status).toBe(400);

    const negative = await postUnix(
      socketPath,
      '/reclaim',
      JSON.stringify({ neededBytes: -5 }),
    );
    expect(negative.status).toBe(400);

    const notFound = await postUnix(socketPath, '/other');
    expect(notFound.status).toBe(404);

    const wrongMethod = await postUnix(socketPath, '/reclaim', undefined, 'GET');
    expect(wrongMethod.status).toBe(405);
  });

  it('removes the socket file on close', async () => {
    server = new ReclaimServer(socketPath, async () => ({
      ok: true,
      freedBytes: 0,
      evicted: 0,
      freeBytes: 0,
    }));
    await server.listen();
    expect(fs.existsSync(socketPath)).toBe(true);

    await server.close();
    expect(fs.existsSync(socketPath)).toBe(false);
  });
});

describe('withReclaimSocket', () => {
  it('appends RECLAIM_SOCKET env and bind mount without mutating input args', () => {
    const original = {
      Image: 'resource-manager:1',
      Env: ['EXISTING=1'],
      HostConfig: {
        Mounts: [{ Target: '/s3/temp', Source: 'vol-1', Type: 'volume' as const }],
      },
    };

    const updated = withReclaimSocket(original, '/host/reclaim.sock');

    expect(updated.Env).toEqual([
      'EXISTING=1',
      `RECLAIM_SOCKET=${RECLAIM_CONTAINER_SOCKET}`,
    ]);
    expect(updated.HostConfig?.Mounts).toEqual([
      { Target: '/s3/temp', Source: 'vol-1', Type: 'volume' },
      {
        Target: RECLAIM_CONTAINER_SOCKET,
        Source: '/host/reclaim.sock',
        Type: 'bind',
      },
    ]);
    expect(original.Env).toEqual(['EXISTING=1']);
    expect(original.HostConfig.Mounts).toHaveLength(1);
  });
});
