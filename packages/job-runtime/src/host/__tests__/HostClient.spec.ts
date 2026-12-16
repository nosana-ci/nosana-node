import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { deriveJobRuntimeStatus, type JobRuntimeStatus } from '../contract.js';
import { HostClient } from '../HostClient.js';

/**
 * The sidecar's status, sent to a stand-in for the node on a unix socket that
 * answers as each test says: taken, refused, dropped, or never answered.
 */
describe('HostClient.reportStatus', () => {
  let dir: string;
  let socketPath: string;
  let server: http.Server | undefined;
  /** Every status the node took. */
  let taken: { method?: string; url?: string; body: unknown }[];
  /** Every request that reached the node. */
  let requests: number;

  const running = (): JobRuntimeStatus =>
    deriveJobRuntimeStatus({ status: 'running', startTime: 1, endTime: null, opStates: [] });
  const finished = (): JobRuntimeStatus => ({
    ...running(),
    running: false,
    result: { ipfsHash: 'QmResult' },
  });

  /** A node on the socket that answers each request with `answer`. */
  const serve = async (answer: 'take' | 'refuse' | 'drop' | 'hang') => {
    server = http.createServer(async (req, res) => {
      requests++;
      if (answer === 'drop') return req.socket.destroy();
      if (answer === 'hang') return;
      let text = '';
      for await (const chunk of req) text += chunk;
      if (answer === 'refuse') {
        return res.writeHead(400).end(JSON.stringify({ error: 'not a job runtime status' }));
      }
      taken.push({ method: req.method, url: req.url, body: JSON.parse(text) });
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
  };

  const close = async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
  };

  const client = (options: ConstructorParameters<typeof HostClient>[1] = {}) =>
    new HostClient(socketPath, { retryDelayMs: 10, retryAttempts: 2, ...options });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-client-'));
    socketPath = path.join(dir, 'host.sock');
    taken = [];
    requests = 0;
  });

  afterEach(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('puts the status to the node as JSON', async () => {
    await serve('take');

    await client().reportStatus(running());

    expect(taken).toEqual([{ method: 'PUT', url: '/status', body: running() }]);
  });

  it('drops a running status after a few tries at a node that is away', async () => {
    await serve('drop');

    await expect(client({ retryAttempts: 50 }).reportStatus(running())).rejects.toThrow();

    expect(requests).toBe(3);
  });

  it('does not retry a status the node refused', async () => {
    await serve('refuse');

    await expect(client().reportStatus(finished())).rejects.toThrow('not a job runtime status');

    expect(requests).toBe(1);
  });

  it('keeps trying the result past the usual tries until the node is back', async () => {
    const sent = client({ retryAttempts: 2 }).reportStatus(finished());
    await new Promise((resolve) => setTimeout(resolve, 100));
    await serve('take');
    await sent;

    expect(taken.map(({ body }) => body)).toEqual([finished()]);
  });

  it('gives the result up once its bound is past', async () => {
    const started = Date.now();

    await expect(client({ finalStatusTimeoutMs: 150 }).reportStatus(finished())).rejects.toThrow();

    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('gives the result up at its bound when the node never answers', async () => {
    await serve('hang');

    await expect(client({ finalStatusTimeoutMs: 150 }).reportStatus(finished())).rejects.toThrow();

    expect(requests).toBe(1);
  });

  it('posts diagnostic error reports best-effort and never rejects when the node refuses or drops', async () => {
    const sample = {
      error_type: 'cloudVolumeMount',
      error_name: 'CloudVolumeMountError',
      error_message: 'raw diagnostic',
      error_stack: '',
    };

    await serve('take');
    await client().reportError(sample);
    expect(taken).toEqual([{ method: 'POST', url: '/error', body: sample }]);

    await close();
    await serve('drop');
    await expect(client().reportError(sample)).resolves.toBeUndefined();
  });
});
