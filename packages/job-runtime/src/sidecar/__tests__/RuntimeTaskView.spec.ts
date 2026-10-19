import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { JobRuntimeDeps } from '../../types.js';
import type { GpuSnapshot } from '../../gpu/gpuStats.js';
import { createJobRuntimeWsConnectionHandler } from '../../wsHandler.js';
import {
  ContainerRuntime,
  RuntimeTaskView,
  runtimeTaskSource,
} from '../RuntimeTaskView.js';
import { RuntimeFlowStore } from '../RuntimeFlowStore.js';
import {
  JOB,
  fakeContainer,
  fakeDocker,
  frame,
  opListing,
  rawStat,
} from './fakeDocker.js';

const GPU0 = 'GPU-aaaaaaaa-0000-0000-0000-000000000000';

let views: RuntimeTaskView[] = [];

function makeView(
  docker: ReturnType<typeof fakeDocker>['docker'],
  gpu?: () => Promise<GpuSnapshot | undefined>,
) {
  const view = new RuntimeTaskView(docker as unknown as ContainerRuntime, JOB, {
    gpu,
    discoveryIntervalMs: 60_000,
    statsIntervalMs: 20,
  });
  views.push(view);
  return view;
}

afterEach(() => {
  for (const view of views) view.stop();
  views = [];
  vi.useRealTimers();
});

/** Just enough deps for WS /flog against a view, signature always valid. */
function flogDeps(view: RuntimeTaskView): JobRuntimeDeps {
  return {
    tasks: runtimeTaskSource(JOB, view),
    chainJobs: {
      get: async () => ({
        project: '11111111111111111111111111111111',
        timeout: 3600,
        node: 'node',
      }),
    },
    auth: { validate: () => true, validateHeader: () => true },
  } as unknown as JobRuntimeDeps;
}

/** Opens WS /flog with `body` on a fake socket. */
function openFlog(view: RuntimeTaskView, body: Record<string, unknown>) {
  const ws = fakeSocket();
  createJobRuntimeWsConnectionHandler(flogDeps(view), { groups: ['runtime'] })(
    ws as never,
  );
  ws.emit(
    'message',
    JSON.stringify({
      path: '/flog',
      header: 'signed',
      body: { jobAddress: JOB, ...body },
    }),
  );
  return ws;
}

function fakeSocket() {
  return Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
    ping: vi.fn(),
  });
}

describe('RuntimeTaskView discovery', () => {
  it('lists the job containers by job and op labels and follows each op', async () => {
    const { docker, state } = fakeDocker();
    state.listing = [opListing('c1', 'op-a'), opListing('c2', 'op-b')];
    const view = makeView(docker);

    await view.discover();

    expect(docker.listContainersByLabels).toHaveBeenCalledWith(
      [`com.nosana.job=${JOB}`, 'com.nosana.op'],
      { all: true },
    );
    expect(docker.getContainer).toHaveBeenCalledWith('c1');
    expect(docker.getContainer).toHaveBeenCalledWith('c2');
    await vi.waitFor(() => {
      expect(docker.getContainer('c1').logs).toHaveBeenCalledTimes(1);
      expect(docker.getContainer('c2').stats).toHaveBeenCalledWith({
        stream: true,
      });
    });
  });

  it('picks up an op that starts later and prefers the running container', async () => {
    const { docker, state } = fakeDocker();
    state.listing = [opListing('c1', 'op-a')];
    const view = makeView(docker);
    await view.discover();

    state.listing = [
      opListing('c1', 'op-a'),
      opListing('old', 'op-b', { state: 'exited', created: 5 }),
      opListing('new', 'op-b', { state: 'running', created: 3 }),
    ];
    await view.discover();

    await vi.waitFor(() =>
      expect(docker.getContainer('new').stats).toHaveBeenCalled(),
    );
    expect(docker.getContainer('old').stats).not.toHaveBeenCalled();
  });

  it('reads an exited container once and never streams its stats', async () => {
    const { docker, state } = fakeDocker();
    state.listing = [opListing('c1', 'op-a', { state: 'exited' })];
    const view = makeView(docker);

    await view.discover();
    await vi.waitFor(() =>
      expect(docker.getContainer('c1').logs).toHaveBeenCalledTimes(1),
    );
    const stream = docker.getContainer('c1').logStreams[0];
    stream.end();
    await vi.waitFor(() => expect(stream.readableEnded).toBe(true));
    await view.discover();

    expect(docker.getContainer('c1').logs).toHaveBeenCalledTimes(1);
    expect(docker.getContainer('c1').stats).not.toHaveBeenCalled();
  });
});

describe('RuntimeTaskView logs', () => {
  it('decodes frames split across chunks into container logs', async () => {
    const { docker, state } = fakeDocker();
    state.listing = [opListing('c1', 'op-a')];
    const view = makeView(docker);
    await view.discover();
    await vi.waitFor(() =>
      expect(docker.getContainer('c1').logStreams).toHaveLength(1),
    );
    const stream = docker.getContainer('c1').logStreams[0];

    const bytes = Buffer.concat([
      frame('2024-01-01T00:00:01.000000000Z hello\n'),
      frame('2024-01-01T00:00:02.000000000Z oops\n', 2),
    ]);
    stream.write(bytes.subarray(0, 20));
    stream.write(bytes.subarray(20));

    await vi.waitFor(() => expect(view.getAllLogs()).toHaveLength(2));
    expect(view.getAllLogs()).toEqual([
      {
        opId: 'op-a',
        group: 'op-a',
        type: 'container',
        timestamp: Date.parse('2024-01-01T00:00:01Z'),
        message: 'hello\n',
      },
      {
        opId: 'op-a',
        group: 'op-a',
        type: 'container',
        timestamp: Date.parse('2024-01-01T00:00:02Z'),
        message: 'oops\n',
      },
    ]);
  });

  it('re-attaches a running container after its stream closed, from the last second seen', async () => {
    const { docker, state } = fakeDocker();
    state.listing = [opListing('c1', 'op-a')];
    const view = makeView(docker);
    await view.discover();
    await vi.waitFor(() =>
      expect(docker.getContainer('c1').logStreams).toHaveLength(1),
    );
    const first = docker.getContainer('c1').logStreams[0];
    first.write(frame('2024-01-01T00:00:10.000000000Z line\n'));
    await vi.waitFor(() => expect(view.getAllLogs()).toHaveLength(1));
    first.end();
    first.resume();
    await vi.waitFor(() => expect(first.readableEnded).toBe(true));

    await view.discover();

    await vi.waitFor(() =>
      expect(docker.getContainer('c1').logs).toHaveBeenCalledTimes(2),
    );
    expect(docker.getContainer('c1').logs.mock.calls[1][0]).toMatchObject({
      follow: true,
      timestamps: true,
      since: Date.parse('2024-01-01T00:00:10Z') / 1000 + 1,
    });
  });

  it('fans live lines out to matching subscribers as flog frames', async () => {
    const { docker, state } = fakeDocker();
    state.listing = [opListing('c1', 'op-a'), opListing('c2', 'op-b')];
    const view = makeView(docker);
    const ws = fakeSocket();
    view.subscribe(ws as never, (log) => log.opId === 'op-b');
    await view.discover();
    await vi.waitFor(() =>
      expect(docker.getContainer('c2').logStreams).toHaveLength(1),
    );

    docker
      .getContainer('c1')
      .logStreams[0].write(frame('2024-01-01T00:00:01Z a\n'));
    docker
      .getContainer('c2')
      .logStreams[0].write(frame('2024-01-01T00:00:02Z b\n'));

    await vi.waitFor(() => expect(view.getAllLogs()).toHaveLength(2));
    expect(ws.send).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(ws.send.mock.calls[0][0]);
    expect(sent.path).toBe('flog');
    expect(JSON.parse(sent.data)).toMatchObject({ opId: 'op-b', message: 'b\n' });
  });

  it('replays history over WS /flog with since and limit, capped at 5000 by default', async () => {
    const { docker, state } = fakeDocker();
    state.listing = [opListing('c1', 'op-a')];
    const view = makeView(docker);
    await view.discover();
    await vi.waitFor(() =>
      expect(docker.getContainer('c1').logStreams).toHaveLength(1),
    );
    const base = Date.parse('2024-01-01T00:00:00Z');
    const frames: Buffer[] = [];
    for (let i = 0; i < 5100; i++) {
      frames.push(frame(`${new Date(base + i).toISOString()} line ${i}\n`));
    }
    docker.getContainer('c1').logStreams[0].write(Buffer.concat(frames));
    // The view keeps every line; the WS route caps the replay.
    await vi.waitFor(() => expect(view.getAllLogs()).toHaveLength(5100));

    const replay = async (body: Record<string, unknown>) => {
      const ws = openFlog(view, body);
      // The replay is sent in one synchronous run, so the first frame means
      // all of them.
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      ws.emit('close');
      return ws.send.mock.calls.map(
        (call) => JSON.parse(JSON.parse(call[0]).data).message as string,
      );
    };

    const all = await replay({});
    expect(all).toHaveLength(5000);
    expect(all[0]).toBe('line 100\n');
    expect(all[4999]).toBe('line 5099\n');

    expect(await replay({ limit: 3 })).toEqual([
      'line 5097\n',
      'line 5098\n',
      'line 5099\n',
    ]);
    expect(await replay({ limit: 10, since: base + 5097 })).toEqual([
      'line 5098\n',
      'line 5099\n',
    ]);
    expect(await replay({ opId: 'op-a', limit: 1 })).toEqual(['line 5099\n']);
  });

  it('serves a group filter from the group label', async () => {
    const { docker, state } = fakeDocker();
    state.listing = [
      opListing('c1', 'op-a', { group: 'train' }),
      opListing('c2', 'op-b'),
    ];
    const view = makeView(docker);
    await view.discover();
    await vi.waitFor(() => {
      expect(docker.getContainer('c1').logStreams).toHaveLength(1);
      expect(docker.getContainer('c2').logStreams).toHaveLength(1);
    });
    docker
      .getContainer('c1')
      .logStreams[0].write(frame('2024-01-01T00:00:01.000000000Z a\n', 1));
    docker
      .getContainer('c2')
      .logStreams[0].write(frame('2024-01-01T00:00:01.000000000Z b\n', 1));
    await vi.waitFor(() => expect(view.getAllLogs()).toHaveLength(2));

    expect(view.getLogsByGroup('train').map((log) => log.opId)).toEqual([
      'op-a',
    ]);
    // A container without the label is its own group, as on the node.
    expect(view.getLogsByGroup('op-b')).toHaveLength(1);

    const ws = openFlog(view, { group: 'train' });
    await vi.waitFor(() => expect(ws.send).toHaveBeenCalledTimes(1));
    expect(JSON.parse(JSON.parse(ws.send.mock.calls[0][0]).data)).toMatchObject(
      { opId: 'op-a', group: 'train', message: 'a\n' },
    );
    ws.emit('close');
  });
});

describe('RuntimeTaskView stats', () => {
  const snapshot = (): GpuSnapshot => ({
    devices: new Map([
      [
        GPU0,
        { index: 0, utilization: 70, memoryUsedMiB: 4096, memoryTotalMiB: 8192 },
      ],
    ]),
    processes: [
      { pid: 1100, gpuUuid: GPU0, memoryUsedMiB: 2048, smPercent: 40 },
      { pid: 9999, gpuUuid: GPU0, memoryUsedMiB: 2048, smPercent: 30 },
    ],
    parents: new Map([
      [1100, 1000],
      [1000, 1],
      [9999, 1],
    ]),
  });

  it('keeps the peak-CPU reading per window and attaches the container GPU share', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { docker, state } = fakeDocker([fakeContainer('c1', { pid: 1000 })]);
    state.listing = [opListing('c1', 'op-a')];
    const gpu = vi.fn(async () => snapshot());
    const view = makeView(docker, gpu);
    await view.discover();
    await vi.waitFor(() =>
      expect(docker.getContainer('c1').statsStreams).toHaveLength(1),
    );

    const stream = docker.getContainer('c1').statsStreams[0];
    stream.write(`${rawStat(10, '2024-01-01T00:00:01Z')}\n`);
    stream.write(`${rawStat(50, '2024-01-01T00:00:02Z', 200)}\n`);
    stream.write(`${rawStat(20, '2024-01-01T00:00:03Z')}\n`);

    await vi.waitFor(() => expect(view.queryStats()).toHaveLength(1));
    const [stat] = view.queryStats();
    expect(stat).toMatchObject({
      opId: 'op-a',
      timestamp: Date.parse('2024-01-01T00:00:02Z'),
      cpu: { cpu_percent: 50 },
      memory: { memory_usage: 200, memory_limit: 1 },
      gpu: {
        gpu_percent: 40,
        memory_usage: 2048,
        memory_limit: 8,
        memory_percent: 25,
        devices: [{ index: 0, gpu_percent: 40, memory_usage: 2048 }],
      },
    });
    expect(docker.getContainer('c1').inspect).toHaveBeenCalledTimes(1);
    expect(view.getLatestStatPerOp(0)).toEqual([stat]);
    expect(view.getLatestStatPerOp(stat.timestamp)).toEqual([]);
  });

  it('attaches no GPU block when the sample fails or the container has no GPUs', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { docker, state } = fakeDocker([
      fakeContainer('c1'),
      fakeContainer('c2', { gpu: false }),
    ]);
    state.listing = [opListing('c1', 'op-a'), opListing('c2', 'op-b')];
    const gpu = vi.fn(async () => undefined);
    const view = makeView(docker, gpu);
    await view.discover();
    await vi.waitFor(() => {
      expect(docker.getContainer('c1').statsStreams).toHaveLength(1);
      expect(docker.getContainer('c2').statsStreams).toHaveLength(1);
    });

    docker
      .getContainer('c1')
      .statsStreams[0].write(`${rawStat(10, '2024-01-01T00:00:01Z')}\n`);
    docker
      .getContainer('c2')
      .statsStreams[0].write(`${rawStat(10, '2024-01-01T00:00:01Z')}\n`);

    await vi.waitFor(() => expect(view.queryStats()).toHaveLength(2));
    for (const stat of view.queryStats()) expect(stat.gpu).toBeUndefined();
    // Only the GPU container asked for a reading.
    expect(gpu).toHaveBeenCalledTimes(1);
  });
});

describe('RuntimeTaskView status and RuntimeFlowStore', () => {
  it('goes init -> running and stays running between operations', async () => {
    const { docker, state } = fakeDocker();
    const view = makeView(docker);
    const flows = new RuntimeFlowStore(JOB, () => view.getStatus());
    const updated = vi.fn();
    view.getEventsEmitter().on('flow:updated', updated);

    await view.discover();
    expect(flows.getFlow(JOB)?.state.status).toBe('init');

    state.listing = [opListing('c1', 'op-a', { state: 'exited' })];
    await view.discover();
    expect(flows.getFlow(JOB)?.state.status).toBe('running');
    expect(flows.getFlowState(JOB)?.status).toBe('running');

    // The node deletes each operation's container when it exits, so a job
    // with none for a while is between operations, not over.
    state.listing = [];
    for (let i = 0; i < 5; i++) await view.discover();
    expect(flows.getFlow(JOB)?.state.status).toBe('running');
    expect(updated).not.toHaveBeenCalled();
  });

  it('attaches nothing from a pass that was listing when it stopped', async () => {
    const { docker, state } = fakeDocker();
    state.listing = [opListing('c1', 'op-a')];
    let release!: () => void;
    docker.listContainersByLabels.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(state.listing);
        }),
    );
    const view = makeView(docker);

    const started = view.start();
    view.stop();
    release();
    await started;

    expect(docker.getContainer).not.toHaveBeenCalled();
    expect(view.getStatus()).toBe('init');
  });

  it('knows only its own job', () => {
    const { docker } = fakeDocker();
    const view = makeView(docker);
    const flows = new RuntimeFlowStore(JOB, () => view.getStatus());

    expect(flows.getFlow('other')).toBeUndefined();
    expect(runtimeTaskSource(JOB, view).get('other')).toBeUndefined();
    expect(runtimeTaskSource(JOB, view).get(JOB)).toBe(view);
  });

  it('refuses the engine half of TaskView', async () => {
    const { docker } = fakeDocker();
    const view = makeView(docker);

    expect(() => view.getOperationsStatus()).toThrow(
      'not served by the sidecar',
    );
    await expect(view.stopTaskManagerOperation()).rejects.toThrow(
      'not served by the sidecar',
    );
  });
});
