import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobRuntimeDeps } from '../api/types.js';
import { JobRuntimeServer } from '../server.js';
import { JOB } from '../api/runtime/__tests__/fakeDocker.js';

const PROJECT = '11111111111111111111111111111111';
const GOOD_AUTH = 'signed-by-owner';

describe('JobRuntimeServer', () => {
  let server: JobRuntimeServer;
  let origin: string;
  let task: Record<string, ReturnType<typeof vi.fn>>;
  const chainLookups = vi.fn(async (id: string) =>
    id === JOB ? { project: PROJECT, timeout: 3600, node: 'n' } : null,
  );
  const stateStream = { subscribe: vi.fn(), unsubscribe: vi.fn() };
  const ssh = {
    authorize: vi.fn(),
    list: vi.fn(async () => [{ sshPublicKey: 'key' }]),
    revoke: vi.fn(),
  };
  const volumes = {
    mount: vi.fn(),
    list: vi.fn(async () => []),
    unmount: vi.fn(async (name: string) => ({ name, flushed: true })),
  };

  beforeEach(async () => {
    task = {
      queryStats: vi.fn(() => [{ opId: 'op', timestamp: 1 }]),
      getOperationsStatus: vi.fn(() => ({ op: 'running' })),
      subscribe: vi.fn(),
      getAllLogs: vi.fn(() => [{ opId: 'op', message: 'hi', timestamp: 1 }]),
      getLogsByOp: vi.fn(() => []),
      getLogsByGroup: vi.fn(() => []),
    };
    chainLookups.mockClear();
    const updateJobDefinition = vi.fn().mockResolvedValue(undefined);
    const deps = {
      flows: {
        getFlow: (id: string) =>
          id === JOB ? { id, state: { status: 'running' } } : undefined,
        getFlowState: () => undefined,
      },
      tasks: { get: (id: string) => (id === JOB ? task : undefined) },
      chainJobs: { get: chainLookups },
      auth: {
        validate: (header: string) => header === GOOD_AUTH,
        validateHeaders: (headers: Record<string, unknown>) =>
          headers.authorization === GOOD_AUTH,
      },
      events: new EventEmitter(),
      ssh,
      volumes,
      stateStream,
      updateJobDefinition,
    } as unknown as JobRuntimeDeps;

    server = new JobRuntimeServer(deps, JOB);
    const port = await server.listen(0);
    origin = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await server.close();
  });

  const get = (path: string, auth = GOOD_AUTH) =>
    fetch(`${origin}${path}`, { headers: { authorization: auth } });

  it('answers GET / with the job address, unauthenticated', async () => {
    const response = await fetch(`${origin}/`);
    expect(response.status).toBe(200);
    expect(await response.json()).toBe(JOB);
  });

  it('serves the runtime routes flat and under /job/<jobAddress>', async () => {
    for (const base of ['', `/job/${JOB}`]) {
      const stats = await get(`${base}/stats`);
      expect(stats.status).toBe(200);
      expect(await stats.json()).toEqual([{ opId: 'op', timestamp: 1 }]);

      const keys = await get(`${base}/ssh/keys`);
      expect(keys.status).toBe(200);
      expect(await keys.json()).toMatchObject({
        job: JOB,
        keys: [{ sshPublicKey: 'key' }],
      });
    }
  });

  it('serves /volumes only directly on the job API, not under /job/<jobAddress>', async () => {
    const vols = await get('/volumes');
    expect(vols.status).toBe(200);
    expect(await vols.json()).toEqual({ volumes: [] });

    const del = await fetch(`${origin}/volumes/datasets`, {
      method: 'DELETE',
      headers: { authorization: GOOD_AUTH },
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({
      unmounted: true,
      name: 'datasets',
      flushed: true,
    });

    expect((await get('/volumes', 'forged')).status).toBe(401);
    expect((await get(`/job/${JOB}/volumes`)).status).toBe(404);
    expect(
      (
        await fetch(`${origin}/job/${JOB}/volumes/datasets`, {
          method: 'DELETE',
          headers: { authorization: GOOD_AUTH },
        })
      ).status,
    ).toBe(404);
  });

  it('checks the job owner signature', async () => {
    expect((await get('/stats', 'forged')).status).toBe(401);
    expect((await get(`/job/${JOB}/stats`, 'forged')).status).toBe(401);
  });

  it('serves the engine routes flat and under /job/<jobAddress>', async () => {
    for (const base of ['', `/job/${JOB}`]) {
      const ops = await get(`${base}/ops`);
      expect(ops.status).toBe(200);
      expect(await ops.json()).toEqual({ op: 'running' });
    }
    expect(task.getOperationsStatus).toHaveBeenCalledTimes(2);
    expect((await get('/ops', 'forged')).status).toBe(401);

    for (const base of ['', `/job/${JOB}`]) {
      const update = await fetch(`${origin}${base}/job-definition`, {
        method: 'POST',
        headers: {
          authorization: GOOD_AUTH,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ version: '0.1', type: 'container', ops: [] }),
      });
      expect(update.status).toBe(202);
    }
  });

  it('answers an unknown flat path 404 without checking the signature', async () => {
    expect((await get('/nonexistent', 'forged')).status).toBe(404);
    expect((await get('/stats/unknown')).status).toBe(404);
    expect(chainLookups).not.toHaveBeenCalled();

    // Under /job/<jobAddress> the signature is checked first, as on the node.
    expect((await get(`/job/${JOB}/unknown`, 'forged')).status).toBe(401);
    expect((await get(`/job/${JOB}/unknown`)).status).toBe(404);
    expect(chainLookups).toHaveBeenCalledTimes(2);
  });

  it('answers 404 for another job id', async () => {
    const response = await get('/job/SomeOtherJob1111111111111111111111111111/stats');
    expect(response.status).toBe(404);
    expect(task.queryStats).not.toHaveBeenCalled();
  });

  it('speaks the WS protocol on the same server, engine paths included', async () => {
    const wsOrigin = origin.replace('http', 'ws');

    const flog = new WebSocket(wsOrigin);
    await new Promise((resolve) => flog.once('open', resolve));
    const message = new Promise<string>((resolve) =>
      flog.once('message', (data) => resolve(data.toString())),
    );
    flog.send(
      JSON.stringify({
        path: '/flog',
        header: GOOD_AUTH,
        body: { jobAddress: JOB },
      }),
    );
    expect(JSON.parse(await message)).toMatchObject({ path: 'flog' });
    // Without a client limit the route replays the newest 5000 lines.
    expect(task.getAllLogs).toHaveBeenCalledWith(5000);
    flog.close();

    const status = new WebSocket(`${wsOrigin}/job/${JOB}`);
    await new Promise((resolve) => status.once('open', resolve));
    status.send(
      JSON.stringify({
        path: '/status',
        header: GOOD_AUTH,
        body: { jobAddress: JOB },
      }),
    );
    await vi.waitFor(() =>
      expect(stateStream.subscribe).toHaveBeenCalledWith(expect.anything(), JOB),
    );
    status.close();
  });
});
