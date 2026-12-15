import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logEmitter, type LogEntry } from '@nosana/common';
import { deriveJobRuntimeStatus, type JobRuntimeStatus } from '@nosana/job-runtime/host';

import { Benchmark, START_SCRIPT_VERSION_ENV } from '../benchmark.js';

const h = vi.hoisted(() => ({
  sessions: [] as any[],
  done: undefined as unknown as Promise<any>,
  submit: vi.fn(),
  kit: {
    authorization: { generate: vi.fn(async (_message: string) => 'node-signed') },
  } as any,
}));

vi.mock('../../job/JobRuntimeSession.js', () => ({
  JobRuntimeSession: class {
    start = vi.fn(async () => undefined);
    remove = vi.fn(async () => undefined);
    constructor(public options: any) {
      h.sessions.push(this);
    }
    get done() {
      return h.done;
    }
  },
}));

vi.mock('../hostManager.js', () => ({
  HostManager: { submitBenchmarkResults: h.submit },
}));

const NODE = 'NodeAddress11111111111111111111111111111111';

vi.mock('../../../sdk/index.js', () => ({ nodeAddress: () => NODE }));

const definition = () =>
  ({
    version: '0.1',
    type: 'container',
    ops: [
      { type: 'container/run', id: 'gpu', args: { image: 'bench' } },
      { type: 'container/run', id: 'disk', args: { image: 'bench', env: { A: '1' } } },
    ],
  }) as any;

function status(opStatuses: string[], state?: any): JobRuntimeStatus {
  return {
    ...deriveJobRuntimeStatus(undefined),
    opStates: opStatuses.map((s, i) => ({
      operationId: `op${i}`,
      status: s,
      exitCode: null,
      errors: [],
    })),
    ...(state ? { result: { state } } : {}),
  };
}

describe('Benchmark', () => {
  let logs: LogEntry[];
  const onLog = (entry: LogEntry) => logs.push(entry);

  beforeEach(() => {
    h.sessions = [];
    logs = [];
    logEmitter.on('log', onLog);
    delete process.env[START_SCRIPT_VERSION_ENV];
  });

  afterEach(() => {
    logEmitter.off('log', onLog);
  });

  const run = (agentMeta?: Record<string, string>) =>
    new Benchmark(
      'bench-1',
      definition(),
      h.kit,
      (agentMeta ? { agentMeta } : {}) as any,
      '/data',
    ).run();

  it('runs the benchmark inline in a runtime, signed by the node, and submits its state', async () => {
    const state = { status: 'success', startTime: 1, endTime: 2, opStates: [] };
    h.done = Promise.resolve(status(['success', 'success'], state));

    await run();

    const [session] = h.sessions;
    expect(session.options).toMatchObject({
      jobAddress: 'bench-1',
      project: NODE,
      dataDir: '/data',
      noSwap: true,
    });
    expect(session.options.sdk).toBe(h.kit);
    expect(h.kit.authorization.generate).toHaveBeenCalledWith(NODE);
    expect(session.options.inline.ops.map((op: any) => op.args.env)).toEqual([
      { authorization: 'node-signed' },
      { A: '1', authorization: 'node-signed' },
    ]);
    expect(h.submit).toHaveBeenCalledWith('bench-1', state);
    expect(session.remove).toHaveBeenCalled();
  });

  it('passes agentMeta env vars into every container/run op without overriding authorization', async () => {
    const state = { status: 'success', startTime: 1, endTime: 2, opStates: [] };
    h.done = Promise.resolve(status(['success', 'success'], state));

    await run({
      AGENT_META_IN_CONTAINER: 'true',
      AGENT_META_RUNTIME_MODE: 'docker',
      authorization: 'should-not-win',
    });

    expect(h.sessions[0].options.inline.ops.map((op: any) => op.args.env)).toEqual([
      {
        AGENT_META_IN_CONTAINER: 'true',
        AGENT_META_RUNTIME_MODE: 'docker',
        authorization: 'node-signed',
      },
      {
        A: '1',
        AGENT_META_IN_CONTAINER: 'true',
        AGENT_META_RUNTIME_MODE: 'docker',
        authorization: 'node-signed',
      },
    ]);
  });

  it('shows the benchmark’s progress from what its runtime reports', async () => {
    h.done = Promise.resolve(status([], { status: 'success', opStates: [] }));
    await run();
    const { onStatus } = h.sessions[0].options;

    onStatus(status(['success', 'running']));
    onStatus(status(['success', 'failed']));

    const progress = logs.filter((l) => l.method === 'progress').map((l) => l.payload);
    expect(progress).toEqual([
      { completed: 1, total: 2 },
      { completed: 2, total: 2 },
    ]);
    expect(
      logs.filter((l) => l.method === 'start').map((l) => l.type),
    ).toEqual(['call', 'return']);
  });

  it('names the start script that launched the node in the results', async () => {
    process.env[START_SCRIPT_VERSION_ENV] = '1.2.3';
    h.done = Promise.resolve(status([], { status: 'success', opStates: [], errors: [] }));

    await run();

    expect(h.submit.mock.calls.at(-1)![1].errors).toEqual([
      `${START_SCRIPT_VERSION_ENV}=1.2.3`,
    ]);
  });

  it('submits nothing for a run that handed no state back, and still removes it', async () => {
    h.submit.mockClear();
    h.done = Promise.resolve({ ...status([]), result: { error: 'boom' } });

    await expect(run()).rejects.toThrow('ended without results: boom');
    expect(h.submit).not.toHaveBeenCalled();
    expect(h.sessions[0].remove).toHaveBeenCalled();
  });
});
