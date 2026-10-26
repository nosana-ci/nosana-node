import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostClient } from '@nosana/job-runtime/host';

import { JobRuntimeHost } from '../JobRuntimeHost.js';

const JOB = 'JobAddr1111111111111111111111111111111111111';

/**
 * Both ends of a job's runtime socket, for real, over a unix socket: the
 * node's JobRuntimeHost and the sidecar's HostClient.
 */
describe('job runtime socket', () => {
  let dir: string;
  let socketPath: string;
  let host: JobRuntimeHost;
  let client: HostClient;
  const sign = vi.fn(async (address: string) => `signed:${address}`);

  const createHost = () => new JobRuntimeHost({ socketPath, jobAddress: JOB, sign });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-runtime-host-'));
    socketPath = path.join(dir, 'host.sock');
    host = createHost();
    await host.listen();
    client = new HostClient(socketPath, {
      retryDelayMs: 10,
      retryAttempts: 50,
    });
  });

  afterEach(async () => {
    await host.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('signs the job address and nothing the sidecar sends', async () => {
    expect(await client.signAuth()).toBe(`signed:${JOB}`);
    expect(sign).toHaveBeenCalledWith(JOB);
  });

  it('lets the sidecar, whatever user it runs as, reach the socket', () => {
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o666);
  });

  it('refuses a socket path a unix socket cannot take, saying why', async () => {
    const long = new JobRuntimeHost({
      ...({} as any),
      socketPath: path.join(dir, 'x'.repeat(120), 'host.sock'),
    });

    await expect(long.listen()).rejects.toThrow('shorter node data directory');
    await long.close();
  });

  it('holds the sidecar’s stop poll until the node stops the job', async () => {
    let reason: string | undefined;
    const stop = client.waitForStop().then((r) => (reason = r));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reason).toBeUndefined();

    host.stop('expired');
    await stop;
    expect(reason).toBe('expired');
    // A sidecar that polls again, after a restart, hears it at once.
    expect(await client.waitForStop()).toBe('expired');
  });

  it('waits out a node that is restarting', async () => {
    await host.close();

    const signed = client.signAuth();
    await new Promise((resolve) => setTimeout(resolve, 50));
    host = createHost();
    await host.listen();

    expect(await signed).toBe(`signed:${JOB}`);
  });

  it('answers nothing else', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) =>
      http
        .request({ socketPath, path: '/status', method: 'PUT' }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
        .on('error', reject)
        .end(),
    );

    expect(status).toBe(404);
  });
});
