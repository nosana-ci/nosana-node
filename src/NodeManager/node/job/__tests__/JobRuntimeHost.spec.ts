import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deriveJobRuntimeStatus,
  HostClient,
  readJson,
  type JobRuntimeStatus,
} from '@nosana/job-runtime/host';

import { JobRuntimeHost } from '../JobRuntimeHost.js';

const JOB = 'JobAddr1111111111111111111111111111111111111';

/**
 * Both ends of a job's runtime socket, for real, over a unix socket: the
 * node's JobRuntimeHost and the sidecar's HostClient.
 */
describe('job runtime socket', () => {
  let dir: string;
  let socketPath: string;
  let statusFile: string;
  let host: JobRuntimeHost;
  let client: HostClient;
  const sign = vi.fn(async (address: string) => `signed:${address}`);
  const onStatus = vi.fn();
  const onErrorReport = vi.fn();

  const createHost = () =>
    new JobRuntimeHost({ socketPath, jobAddress: JOB, sign, statusFile, onStatus, onErrorReport });

  /** A PUT of `body` as it is, answered with its status code. */
  const put = (route: string, body: string) =>
    new Promise<number | undefined>((resolve, reject) =>
      http
        .request(
          {
            socketPath,
            path: route,
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        )
        .on('error', reject)
        .end(body),
    );

  const running = (): JobRuntimeStatus =>
    deriveJobRuntimeStatus({ status: 'running', startTime: 1, endTime: null, opStates: [] });

  beforeEach(async () => {
    onStatus.mockReset();
    onErrorReport.mockReset();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-runtime-host-'));
    socketPath = path.join(dir, 'host.sock');
    statusFile = path.join(dir, 'status.json');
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

  it('keeps the status the sidecar sends in the job’s directory', async () => {
    await client.reportStatus(running());
    const finished = { ...running(), running: false, result: { ipfsHash: 'QmResult' } };
    await client.reportStatus(finished);

    expect(readJson(statusFile)).toEqual(finished);
    expect(onStatus).toHaveBeenCalledTimes(2);
    expect(onStatus).toHaveBeenLastCalledWith(finished);
    // Renamed into place, nothing left beside it.
    expect(fs.readdirSync(dir).sort()).toEqual(['host.sock', 'status.json']);
  });

  it('answers a status with 204 and no body', async () => {
    expect(await put('/status', JSON.stringify(running()))).toBe(204);
  });

  it('refuses a status it cannot read, keeping the one it had', async () => {
    await client.reportStatus(running());

    expect(await put('/status', JSON.stringify({ status: 'running' }))).toBe(400);
    expect(
      await put('/status', JSON.stringify({ ...running(), result: { ipfsHash: 42 } })),
    ).toBe(400);
    expect(await put('/status', 'not json')).toBe(400);
    await expect(
      client.reportStatus({ ...running(), result: { ipfsHash: 42 } } as any),
    ).rejects.toThrow('not a job runtime status');

    expect(readJson(statusFile)).toEqual(running());
    expect(onStatus).toHaveBeenCalledOnce();
  });

  it('takes an inline run’s whole flow state as its result', async () => {
    // Well past express's default 100 KB.
    const logs = Array.from({ length: 64 }, () => 'x'.repeat(256 * 1024));
    const finished = {
      ...running(),
      running: false,
      result: { state: { status: 'success', opStates: [], logs } as any },
    };

    await client.reportStatus(finished);

    expect(readJson<JobRuntimeStatus>(statusFile)?.result?.state).toEqual(finished.result.state);
  });

  it('waits out a node that is restarting with the result', async () => {
    await host.close();

    const finished = { ...running(), running: false, result: { ipfsHash: 'QmResult' } };
    const sent = client.reportStatus(finished);
    await new Promise((resolve) => setTimeout(resolve, 50));
    host = createHost();
    await host.listen();
    await sent;

    expect(readJson(statusFile)).toEqual(finished);
  });

  it('forwards valid diagnostic error reports and rejects malformed payloads', async () => {
    const sample = {
      error_type: 'cloudVolumeFlush',
      error_name: 'CloudVolumeFlushError',
      error_message: 'raw flush detail',
      error_stack: 'Error: trace',
    };
    await client.reportError(sample);
    expect(onErrorReport).toHaveBeenCalledWith(sample);

    const statusCode = await new Promise<number | undefined>((resolve, reject) =>
      http
        .request(
          {
            socketPath,
            path: '/error',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        )
        .on('error', reject)
        .end(JSON.stringify({ error_type: '' })),
    );
    expect(statusCode).toBe(400);
  });

  it('answers nothing else', async () => {
    expect(await put('/seed', '{}')).toBe(404);
  });
});
