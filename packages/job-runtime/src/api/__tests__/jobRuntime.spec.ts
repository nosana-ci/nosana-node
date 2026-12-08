import { EventEmitter } from 'events';
import WebSocket from 'ws';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createJobRuntimeHandler } from '../router.js';
import { JobDefinitionUpdateError } from '../routes/putJobDefinition.js';
import type { JobRuntimeDeps, JobRuntimeGroup } from '../types.js';
import { serveJobRuntime } from './harness.js';

const JOB = 'JobAddr1111111111111111111111111111111111111';
// Any valid base58 pubkey works — the fake validator ignores it.
const PROJECT = '11111111111111111111111111111111';
const GOOD_AUTH = 'signed-by-owner';

type FlowStub = {
  id: string;
  jobDefinition: unknown;
  state: {
    status: string;
    startTime: number;
    endTime: number | null;
    opStates: unknown[];
    secrets?: Record<string, unknown>;
    errors?: unknown[];
  };
};

function makeDeps(flow: FlowStub) {
  const events = new EventEmitter();
  const subscribed: WebSocket[] = [];
  const task = {
    getOperationsStatus: () => ({ op1: 'success' }),
    getCurrentGroup: () => 'group-1',
    getCurrentGroupStatus: () => ({ op1: 'success' }),
    getGroupStatus: (group: string) =>
      group === 'group-1' ? { op1: 'success' } : undefined,
    getOperationStatus: (opId: string) =>
      opId === 'op1' ? { status: 'success' } : undefined,
    getEventsEmitter: () => new EventEmitter(),
    subscribe: (ws: WebSocket) => {
      subscribed.push(ws);
    },
    getAllLogs: () => [{ opId: 'op1', message: 'hello from op', type: 'info' }],
    getLogsByOp: () => [],
    getLogsByGroup: () => [],
    queryStats: vi.fn(() => [{ opId: 'op1', timestamp: 1 }]),
    getLatestStatPerOp: () => [],
    restartTaskManagerOperation: vi.fn().mockResolvedValue(undefined),
    restartTaskManagerGroupOperations: vi.fn().mockResolvedValue(undefined),
    stopTaskManagerOperation: vi.fn().mockResolvedValue(undefined),
    stopTaskManagerGroupOperations: vi.fn().mockResolvedValue(undefined),
  };

  const updateJobDefinition = vi.fn().mockResolvedValue(undefined);
  const deps: JobRuntimeDeps = {
    flows: {
      getFlow: (id: string) => (id === JOB ? flow : undefined),
      getFlowState: (id: string) => (id === JOB ? flow.state : undefined),
    } as never,
    tasks: { get: (id: string) => (id === JOB ? (task as never) : undefined) },
    chainJobs: {
      get: async (id: string) =>
        id === JOB ? { project: PROJECT, timeout: 3600, node: 'node' } : null,
    },
    auth: {
      validate: (header: string) => header === GOOD_AUTH,
      validateHeaders: (headers) => headers.authorization === GOOD_AUTH,
    },
    events,
    serviceStatus: () => 'ONLINE',
    updateJobDefinition,
  };

  return { deps, events, task, subscribed, updateJobDefinition };
}

function newFlow(): FlowStub {
  return {
    id: JOB,
    jobDefinition: { version: '0.1', type: 'container', ops: [] },
    state: {
      status: 'running',
      startTime: 1,
      endTime: null,
      opStates: [],
      errors: [],
    },
  };
}

/** Sends one WS subscribe message and resolves with the first frame or close. */
function subscribeWs(wsOrigin: string, path: string, jobAddress = JOB) {
  const ws = new WebSocket(wsOrigin);
  return new Promise<{ frame?: any; code?: number }>((resolve) => {
    ws.on('open', () =>
      ws.send(
        JSON.stringify({ path, header: GOOD_AUTH, body: { jobAddress } }),
      ),
    );
    ws.on('message', (data) => {
      resolve({ frame: JSON.parse(data.toString()) });
      ws.close();
    });
    ws.on('close', (code) => resolve({ code }));
  });
}

describe('job API mounted at /job/:jobId', () => {
  let flow: FlowStub;
  let made: ReturnType<typeof makeDeps>;
  let served: Awaited<ReturnType<typeof serveJobRuntime>>;
  let base: string;

  const get = (path: string, auth = GOOD_AUTH) =>
    fetch(`${base}${path}`, { headers: { authorization: auth } });
  const post = (path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        authorization: GOOD_AUTH,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const put = (path: string, body?: unknown, auth = GOOD_AUTH) =>
    fetch(`${base}${path}`, {
      method: 'PUT',
      headers: {
        authorization: auth,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  beforeEach(async () => {
    flow = newFlow();
    made = makeDeps(flow);
    served = await serveJobRuntime(made.deps);
    base = `${served.origin}/job/${JOB}`;
  });

  afterEach(async () => {
    await served.close();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const response = await fetch(`${base}/results`);
    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Unauthorized Request');
  });

  it('rejects a wrong signature with 401', async () => {
    const response = await get('/results', 'forged');
    expect(response.status).toBe(401);
  });

  it('rejects a job the chain does not know with 400', async () => {
    const response = await fetch(`${served.origin}/job/Unknown/results`, {
      headers: { authorization: GOOD_AUTH },
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Could not find job with id Unknown');
  });

  it('serves results once waiting-for-result, emitting job-result', async () => {
    flow.state.status = 'waiting-for-result';
    const emitted: unknown[] = [];
    made.events.on('job-result', (data) => emitted.push(data));

    const response = await get('/results');

    expect(response.status).toBe(200);
    expect(JSON.parse(await response.text()).status).toBe('waiting-for-result');
    expect(emitted).toEqual([{ id: JOB }]);
  });

  it('refuses results while the job is still running', async () => {
    const response = await get('/results');
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('cannot get job result at this time');
  });

  it('serves the job definition once it is set', async () => {
    const response = await get('/job-definition');
    expect(response.status).toBe(200);
    expect(JSON.parse(await response.text())).toEqual(flow.jobDefinition);

    flow.state.status = 'waiting-for-job-definition';
    expect((await get('/job-definition')).status).toBe(400);
  });

  it('accepts the api-listen job-definition POST and relays it as an event', async () => {
    flow.state.status = 'waiting-for-job-definition';
    const emitted: any[] = [];
    made.events.on('job-definition', (data) => emitted.push(data));

    const definition = { version: '0.1', type: 'container', ops: [] };
    const response = await post('/job-definition', definition);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('Job definition received');
    expect(emitted).toEqual([{ id: JOB, jobDefinition: definition }]);
  });

  it('refuses an invalid api-listen job-definition POST with 400 without emitting job-definition', async () => {
    flow.state.status = 'waiting-for-job-definition';
    const emitted: any[] = [];
    made.events.on('job-definition', (data) => emitted.push(data));

    const badSchema = await post('/job-definition', { version: '0.1', ops: 'bad' });
    expect(badSchema.status).toBe(400);
    expect(await badSchema.json()).toMatchObject({
      error: 'Invalid job definition',
      details: expect.any(Array),
    });

    const badDeps = await post('/job-definition', {
      version: '0.1',
      type: 'container',
      ops: [
        {
          type: 'container/run',
          id: 'work',
          args: { image: 'ubuntu' },
          execution: { depends_on: ['missing'] },
        },
      ],
    });
    expect(badDeps.status).toBe(400);

    const badTee = await post('/job-definition', {
      version: '0.1',
      type: 'container',
      ops: [
        {
          type: 'container/run',
          id: 'work',
          args: { image: 'ubuntu', trusted_execution_env: 'SEV-SNP' },
        },
      ],
    });
    expect(badTee.status).toBe(400);
    expect(emitted).toEqual([]);
  });

  it('refuses the job-definition POST when not waiting for one', async () => {
    const response = await post('/job-definition', { ops: [] });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe(
      'cannot send job definition at this time',
    );
  });

  it('accepts PUT /job-definition while waiting-for-job-definition and relays it as an event', async () => {
    flow.state.status = 'waiting-for-job-definition';
    const emitted: any[] = [];
    const definition = { version: '0.1', type: 'container', ops: [] };

    // Without an api-listen listener waiting, PUT rejects with 409.
    const noListener = await put('/job-definition', definition);
    expect(noListener.status).toBe(409);
    expect(made.updateJobDefinition).not.toHaveBeenCalled();

    made.events.on('job-definition', (data) => emitted.push(data));
    const response = await put('/job-definition', definition);

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ message: 'Job definition received' });
    expect(emitted).toEqual([{ id: JOB, jobDefinition: definition }]);
    expect(made.updateJobDefinition).not.toHaveBeenCalled();
  });

  it('accepts PUT /job-definition and delegates to updateJobDefinition', async () => {
    const nextDef = { version: '0.1', type: 'container', ops: [] };
    const response = await put('/job-definition', nextDef);

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      message: 'Job definition update initiated',
    });
    expect(made.updateJobDefinition).toHaveBeenCalledWith(nextDef);
  });

  it('rejects PUT /job-definition with 401 without valid owner auth and maps update errors', async () => {
    const validDef = { version: '0.1', type: 'container', ops: [] };
    expect((await put('/job-definition', validDef, 'forged')).status).toBe(401);

    const invalidSchema = await put('/job-definition', ['not-an-object']);
    expect(invalidSchema.status).toBe(400);
    expect(await invalidSchema.json()).toMatchObject({
      error: 'Invalid job definition',
      details: expect.any(Array),
    });

    made.updateJobDefinition.mockRejectedValueOnce(
      new JobDefinitionUpdateError('Invalid job definition', 400, ['bad op']),
    );
    const invalid = await put('/job-definition', validDef);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({
      error: 'Invalid job definition',
      details: ['bad op'],
    });

    made.updateJobDefinition.mockRejectedValueOnce(
      new JobDefinitionUpdateError('Job is stopping', 409),
    );
    const conflict = await put('/job-definition', validDef);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'Job is stopping' });
  });

  it('serves operation and group status from the task manager', async () => {
    expect(await (await get('/ops')).json()).toEqual({ op1: 'success' });
    expect(await (await get('/ops/op1')).json()).toEqual({
      status: 'success',
    });
    expect((await get('/ops/missing')).status).toBe(404);
    expect(await (await get('/group/current')).json()).toEqual({
      op1: 'success',
    });
    expect(await (await get('/group/group-1')).json()).toEqual({
      op1: 'success',
    });
    expect((await get('/group/missing')).status).toBe(404);
  });

  it('restarts and stops operations and groups', async () => {
    const restartOp = await post('/group/g1/operation/op1/restart');
    expect(restartOp.status).toBe(202);
    expect(made.task.restartTaskManagerOperation).toHaveBeenCalledWith(
      'g1',
      'op1',
    );

    expect((await post('/group/g1/restart')).status).toBe(202);
    expect(made.task.restartTaskManagerGroupOperations).toHaveBeenCalledWith(
      'g1',
    );

    const stopOp = await post('/group/g1/operation/op1/stop');
    expect(await stopOp.json()).toEqual({ message: 'Operation Stopped' });
    expect(made.task.stopTaskManagerOperation).toHaveBeenCalledWith(
      'g1',
      'op1',
    );

    expect((await post('/group/g1/stop')).status).toBe(200);
    expect(made.task.stopTaskManagerGroupOperations).toHaveBeenCalledWith('g1');
  });

  it('serves the exposed urls with the service status', async () => {
    expect((await get('/endpoints')).status).toBe(400);

    flow.state.secrets = { [JOB]: { op1: 'https://example' } };
    const response = await get('/endpoints');
    expect(await response.json()).toEqual({
      urls: { op1: 'https://example' },
      status: 'ONLINE',
    });
  });

  it('emits stop-job on POST /stop', async () => {
    const emitted: unknown[] = [];
    made.events.on('stop-job', (id) => emitted.push(id));

    const response = await post('/stop');

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('job stopped successfully');
    expect(emitted).toEqual([JOB]);
  });

  it('streams the redacted job info as server-sent events', async () => {
    flow.state.endTime = 2;
    flow.state.opStates = [{ operationId: 'op1', logs: ['x'], providerId: 'p' }];
    (flow.state as any).revisions = [
      { opStates: [{ operationId: 'op1', logs: ['old'], providerId: 'old-p' }] },
    ];

    const response = await get('/info');
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const body = await response.text();
    const data = JSON.parse(body.split('data: ')[1]);

    expect(body.startsWith(': connected\n\n')).toBe(true);
    expect(data.opStates).toEqual([{ operationId: 'op1' }]);
    expect(data.revisions).toEqual([{ opStates: [{ operationId: 'op1' }] }]);
    expect(data.operations).toEqual({
      all: { op1: 'success' },
      currentGroup: 'group-1',
      currentGroupStatus: { op1: 'success' },
    });
  });

  it('queries stats over the requested window', async () => {
    expect((await get('/stats?interval=7')).status).toBe(400);

    const response = await get('/stats?interval=10&start=1&end=2');
    expect(await response.json()).toEqual([{ opId: 'op1', timestamp: 1 }]);
    expect(made.task.queryStats).toHaveBeenCalledWith(1, 2, 10_000);
  });

  it('streams task logs over the WS flog path with owner auth', async () => {
    const { frame } = await subscribeWs(served.wsOrigin, '/flog');

    expect(frame.path).toBe('flog');
    expect(JSON.parse(frame.data).message).toBe('hello from op');
  });

  it('closes the WS on an unknown path', async () => {
    const { code } = await subscribeWs(served.wsOrigin, '/nope');
    expect(code).toBe(3003);
  });
});

describe('route groups', () => {
  let served: Awaited<ReturnType<typeof serveJobRuntime>> | undefined;

  afterEach(async () => {
    await served?.close();
    served = undefined;
  });

  async function serve(groups: JobRuntimeGroup[]) {
    served = await serveJobRuntime(makeDeps(newFlow()).deps, { groups });
    return (path: string) =>
      fetch(`${served!.origin}/job/${JOB}${path}`, {
        headers: { authorization: GOOD_AUTH },
      }).then((response) => response.status);
  }

  it('serves only the engine routes from an engine-only handler', async () => {
    const status = await serve(['engine']);
    expect(await status('/ops')).toBe(200);
    expect(await status('/stats')).toBe(404);
    expect(await status('/ssh/keys')).toBe(404);

    expect((await subscribeWs(served!.wsOrigin, '/flog')).code).toBe(3003);
    expect((await subscribeWs(served!.wsOrigin, '/terminal')).code).toBe(3003);
  });

  it('serves only the runtime routes from a runtime-only handler', async () => {
    const status = await serve(['runtime']);
    expect(await status('/stats')).toBe(200);
    expect(await status('/ops')).toBe(404);
    expect(await status('/results')).toBe(404);

    expect((await subscribeWs(served!.wsOrigin, '/log')).code).toBe(3003);
    expect((await subscribeWs(served!.wsOrigin, '/status')).code).toBe(3003);
    expect((await subscribeWs(served!.wsOrigin, '/flog')).frame.path).toBe(
      'flog',
    );
  });

  it('keeps the owner signature in front of both groups', async () => {
    const status = await serve(['runtime']);
    const response = await fetch(`${served!.origin}/job/${JOB}/stats`);
    expect(response.status).toBe(401);
    expect(await status('/stats')).toBe(200);
  });
});

describe('createJobRuntimeHandler', () => {
  it('falls through to the host app when no job resolves', async () => {
    const app = express();
    app.use(createJobRuntimeHandler(makeDeps(newFlow()).deps, () => undefined));
    app.get('/', (_, res) => res.send('host'));
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };

    const response = await fetch(`http://127.0.0.1:${port}/`);

    expect(await response.text()).toBe('host');
    server.close();
  });
});
