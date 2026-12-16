import fs from 'fs';
import os from 'os';
import path from 'path';
import type EventEmitter from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'crypto';
import { getAddressDecoder } from '@solana/kit';
import { JobState, type Flow, type JobDefinition } from '@nosana/kit';

import { JOB_LABEL, NODE_LABEL } from '@nosana/container-orchestrator';

import type { JobRuntimeSeed, JobRuntimeStatus } from '../../host/contract.js';
import type { ResourceCacheChanges } from '../../resources/records.js';
import { createInitialFlow } from '../../taskManager/helpers/createInitialFlow.js';
import { readJson } from '../../utils/files.js';
import { RcloneMountManager } from '../../provider/rclone/RcloneMountManager.js';
import type { JobRuntimeServerConfig } from '../../config.js';
import { runJob, type JobRuntime } from '../runJob.js';

/**
 * The sidecar's whole job, in process: its edges (the chain, IPFS, the
 * container runtime, the operations' containers and the node's socket) are
 * fakes, everything between them is real, the job API and the job's
 * directory included.
 */
const h = vi.hoisted(() => ({
  ipfs: { retrieve: vi.fn(), pin: vi.fn() },
  getJob: vi.fn(),
  run: vi.fn(),
  stop: vi.fn(async () => undefined),
  orchestration: {} as any,
  orchestrationArgs: [] as unknown[],
  host: {} as any,
  /** Every status the node took, in order. */
  statuses: [] as unknown[],
}));

vi.mock('@nosana/kit', async (original) => ({
  ...(await original<object>()),
  createIpfsClient: () => h.ipfs,
}));

vi.mock('../../chain.js', () => ({
  createJobRuntimeChain: () => ({
    getJob: h.getJob,
    chainJobs: {
      get: async (address: string) => {
        const job = await h.getJob(address);
        return { project: job.project.toString(), timeout: 3600, node: job.node.toString() };
      },
    },
    auth: {
      validate: () => true,
      validateHeaders: (headers: Record<string, unknown>) =>
        headers.authorization === 'owner',
    },
  }),
  servesOneJob: (_job: string, jobs: unknown) => jobs,
}));

vi.mock('@nosana/container-orchestrator', async (original) => ({
  ...(await original<object>()),
  selectContainerOrchestrationProvider: (...args: unknown[]) => {
    h.orchestrationArgs = args;
    return h.orchestration;
  },
}));

vi.mock('../../provider/ContainerProvider.js', async (original) => {
  const actual = await original<typeof import('../../provider/ContainerProvider.js')>();
  return {
    ...actual,
    // The real one, but for the operations' containers.
    ContainerProvider: class extends actual.ContainerProvider {
      runTaskManagerOperation = h.run;
      stopTaskManagerOperation = h.stop;
    },
  };
});

vi.mock('../../host/HostClient.js', () => ({
  HostRequestError: class extends Error {},
  HostClient: class {
    constructor() {
      return h.host;
    }
  },
}));

const addressOf = (bytes: Uint8Array) => getAddressDecoder().decode(bytes);
const NODE = addressOf(new Uint8Array(32).fill(7));
const PROJECT = addressOf(new Uint8Array(32).fill(9));

const definition = (extra: Partial<JobDefinition> = {}): JobDefinition =>
  ({
    version: '0.1',
    type: 'container',
    ops: [{ type: 'container/run', id: 'work', args: { image: 'ubuntu' } }],
    ...extra,
  }) as JobDefinition;

/** An operation that exits at once, or waits for its stop when asked to. */
function operation({ untilStopped = false } = {}) {
  return async (
    _flow: Flow,
    _op: unknown,
    controller: AbortController,
    emitter: EventEmitter,
  ) => {
    emitter.emit('start');
    if (untilStopped && !controller.signal.aborted) {
      await new Promise<void>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    }
    emitter.emit('exit', { exitCode: 0 });
    emitter.emit('end');
  };
}

describe('runJob', () => {
  let job: string;
  let dataDir: string;
  let hostDir: string;
  let statuses: JobRuntimeStatus[];
  let stopNow: (reason: string) => void;
  let runtime: JobRuntime | undefined;
  let origin: () => string;

  let kind: JobRuntimeServerConfig['kind'];
  const config = (): JobRuntimeServerConfig => ({
    jobAddress: job,
    kind,
    nodeAddress: NODE,
    network: 'devnet',
    containerRuntime: 'docker',
    dockerSocket: '/var/run/docker.sock',
    gpu: 'all',
    frp: { serverAddr: 'frp.example', serverPort: 7000, containerImage: 'frpc:1' },
    resourceManagerImage: 'resource-manager:1',
    nodeVersion: '1.0.0',
    hostDir,
    port: 0,
    dataDir,
  });

  /** What the node writes before it starts the sidecar. */
  const seed = (inline?: JobRuntimeSeed['inline']) =>
    fs.writeFileSync(
      path.join(hostDir, 'seed.json'),
      JSON.stringify({
        version: 1,
        resources: { images: {}, volumes: {}, marketImages: [], marketVolumes: [] },
        ...(inline ? { inline } : {}),
      } satisfies JobRuntimeSeed),
    );

  const start = async () => {
    runtime = await runJob(config());
    return runtime;
  };

  /** The last status the node took. */
  const last = () => statuses.at(-1)!;

  beforeEach(() => {
    job = addressOf(randomBytes(32));
    kind = 'onchain';
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-job-'));
    hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-job-host-'));
    seed();
    h.statuses = [];
    statuses = h.statuses as JobRuntimeStatus[];

    const stop = new Promise<string>((resolve) => (stopNow = resolve));
    h.host = {
      waitForStop: vi.fn(() => stop),
      signAuth: vi.fn(async () => 'node-signature'),
      reportStatus: vi.fn(async (status: unknown) => void h.statuses.push(status)),
    };
    h.orchestration = {
      name: 'docker',
      pullImage: vi.fn(async () => undefined),
      stopAndDeleteContainer: vi.fn(async () => undefined),
      runFlowContainer: vi.fn(async () => ({ id: 'frpc' })),
      getContainersByLabels: vi.fn(async () => []),
      hasVolume: vi.fn(async () => false),
      deleteVolume: vi.fn(async () => undefined),
      deleteImage: vi.fn(async () => undefined),
    };
    h.getJob.mockResolvedValue({
      project: PROJECT,
      node: NODE,
      ipfsJob: 'QmDefinition',
      state: JobState.QUEUED,
      timeout: 3600,
    });
    h.ipfs.retrieve.mockResolvedValue(definition());
    h.ipfs.pin.mockResolvedValue('QmResult');
    h.run.mockImplementation(operation());

    const log = vi.spyOn(console, 'log');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    origin = () => {
      const line = log.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.startsWith('Job API listening on :'));
      return `http://127.0.0.1:${line!.split(':').at(-1)}`;
    };
    log.mockImplementation(() => undefined);
  });

  afterEach(async () => {
    stopNow('quit');
    await runtime?.close();
    runtime = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(hostDir, { recursive: true, force: true });
  });

  it('runs the job it was given the address of, and reports its result’s hash', async () => {
    const { done } = await start();
    await done;

    expect(h.getJob).toHaveBeenCalledWith(job);
    expect(h.ipfs.retrieve).toHaveBeenCalledWith('QmDefinition');
    expect(h.run).toHaveBeenCalledOnce();

    expect(h.ipfs.pin).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success' }),
    );
    expect(last()).toMatchObject({
      phase: 'success',
      running: false,
      exitCode: 0,
      result: { ipfsHash: 'QmResult' },
    });
    // Nothing before the result reads as over to the node.
    for (const status of statuses.slice(0, -1)) {
      expect(status.running).toBe(true);
      expect(status.result).toBeUndefined();
    }
  });

  it('sends its statuses to the node and writes none in the job’s directory', async () => {
    await (await start()).done;

    expect(h.host.reportStatus).toHaveBeenCalled();
    expect(fs.existsSync(path.join(hostDir, 'status.json'))).toBe(false);
  });

  it('sends one status at a time, the latest waiting, and the result last', async () => {
    let inFlight = 0;
    let most = 0;
    h.host.reportStatus.mockImplementation(async (status: unknown) => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      h.statuses.push(status);
    });

    await (await start()).done;

    expect(most).toBe(1);
    expect(last()).toMatchObject({ result: { ipfsHash: 'QmResult' } });
    expect(statuses.filter((status) => status.result)).toHaveLength(1);
  });

  it('runs the job on while the node does not take its statuses', async () => {
    h.host.reportStatus.mockImplementation(async (status: JobRuntimeStatus) => {
      if (!status.result) throw new Error('socket hang up');
      h.statuses.push(status);
    });

    await (await start()).done;

    expect(h.run).toHaveBeenCalledOnce();
    expect(statuses).toEqual([expect.objectContaining({ result: { ipfsHash: 'QmResult' } })]);
  });

  it('is over all the same when the node never takes its result', async () => {
    h.host.reportStatus.mockRejectedValue(new Error('aborted'));

    await (await start()).done;

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`The node did not take the result of job ${job}`),
    );
  });

  it('stamps the job and the node on everything it starts', async () => {
    await (await start()).done;

    expect(h.orchestrationArgs[4]).toMatchObject({
      labels: { [JOB_LABEL]: job, [NODE_LABEL]: NODE },
    });
  });

  it('pulls into the cache itself, and writes down what it changed for the node', async () => {
    await (await start()).done;
    await vi.waitFor(() => expect(h.orchestration.runFlowContainer).toHaveBeenCalled());

    expect(h.orchestration.pullImage).toHaveBeenCalledWith('frpc:1', undefined, undefined, false);
    const changes = readJson<ResourceCacheChanges>(path.join(hostDir, 'resources.json'));
    expect(changes?.images['frpc:1']).toMatchObject({ usage: 1, isPrivate: false });
  });

  it('refuses to start without the node’s seed', async () => {
    fs.rmSync(path.join(hostDir, 'seed.json'));

    await expect(start()).rejects.toThrow('left no seed');
  });

  it('refuses a seed of a version it does not know, leaving the reason as its result', async () => {
    fs.writeFileSync(
      path.join(hostDir, 'seed.json'),
      JSON.stringify({ version: 2, resources: {} }),
    );

    await expect(start()).rejects.toThrow(
      `The seed of job ${job} is version 2; this job runtime reads up to version 1`,
    );
    // Over for the node, which does not start it again and pins the reason.
    expect(last()).toMatchObject({
      phase: 'failed',
      running: false,
      result: { error: expect.stringContaining('is version 2') },
    });
    expect(h.getJob).not.toHaveBeenCalled();
  });

  it('removes the frpc publishing its job API when it closes', async () => {
    const runtime = await start();
    await runtime.done;
    await runtime.close();

    expect(h.orchestration.stopAndDeleteContainer).toHaveBeenCalledWith(
      `frpc-job-runtime-${job}`,
    );
  });

  it('publishes its job API at <job>.<frp server> with its own frpc', async () => {
    await (await start()).done;

    await vi.waitFor(() => expect(h.orchestration.runFlowContainer).toHaveBeenCalled());
    const [image, args] = h.orchestration.runFlowContainer.mock.calls[0];
    expect(image).toBe('frpc:1');
    expect(args.name).toBe(`frpc-job-runtime-${job}`);
    expect(JSON.parse(args.env.FRP_PROXIES)).toEqual([
      {
        name: `job-runtime-${job}`,
        localIp: `job-runtime-${job}`,
        localPorts: '0',
        customDomain: `${job}.frp.example`,
      },
    ]);
  });

  it('fails a job whose definition does not validate, and still reports a result', async () => {
    h.ipfs.retrieve.mockResolvedValue({ version: '0.1', ops: 'not ops' });

    await (await start()).done;

    expect(h.run).not.toHaveBeenCalled();
    expect(h.ipfs.pin).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'validation-error' }),
    );
    expect(last()).toMatchObject({ phase: 'failed', result: { ipfsHash: 'QmResult' } });
  });

  it('fails a job with no definition onchain', async () => {
    // The kit reads an unset hash as none.
    h.getJob.mockResolvedValue({
      project: PROJECT,
      node: NODE,
      ipfsJob: null,
      state: JobState.QUEUED,
      timeout: 3600,
    });

    await (await start()).done;

    expect(h.ipfs.retrieve).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ phase: 'failed', result: { ipfsHash: 'QmResult' } });
    expect(last().errors.join()).toContain('has no definition onchain');
  });

  it('refuses a TEE operation on a node that offers no TEE runtime', async () => {
    h.ipfs.retrieve.mockResolvedValue(
      definition({
        ops: [
          {
            type: 'container/run',
            id: 'work',
            args: { image: 'ubuntu', trusted_execution_env: 'SEV-SNP' },
          },
        ] as any,
      }),
    );

    await (await start()).done;

    expect(h.run).not.toHaveBeenCalled();
    expect(last().errors).toContain('Node does not support Trusted Execution Environments');
  });

  it('ends a job the node stopped before it ran as stopped', async () => {
    h.ipfs.retrieve.mockReturnValue(new Promise(() => {}));

    const { done } = await start();
    await vi.waitFor(() => expect(h.ipfs.retrieve).toHaveBeenCalled());
    stopNow('expired');
    await done;

    expect(h.run).not.toHaveBeenCalled();
    expect(last()).toMatchObject({
      phase: 'stopped',
      running: false,
      result: { ipfsHash: 'QmResult' },
    });
  });

  it('stops a running job with the node’s reason', async () => {
    h.run.mockImplementation(operation({ untilStopped: true }));

    const { done } = await start();
    await vi.waitFor(() => expect(h.run).toHaveBeenCalled());
    stopNow('expired');
    await done;

    // An expired job did what it was asked for as long as it was asked.
    expect(last()).toMatchObject({ phase: 'success', result: { ipfsHash: 'QmResult' } });
  });

  it('waits for the poster to post an api-listen definition', async () => {
    h.ipfs.retrieve.mockResolvedValue(
      definition({ logistics: { send: { type: 'api-listen', args: {} } } } as any),
    );

    const { done } = await start();
    await vi.waitFor(() =>
      expect(statuses.at(-1)?.status).toBe('waiting-for-job-definition'),
    );
    expect(h.run).not.toHaveBeenCalled();

    const response = await fetch(`${origin()}/job-definition`, {
      method: 'POST',
      headers: { authorization: 'owner', 'content-type': 'application/json' },
      body: JSON.stringify(definition()),
    });
    expect(response.status).toBe(202);
    await done;

    expect(h.run).toHaveBeenCalledOnce();
    expect(last()).toMatchObject({ phase: 'success' });
  });

  it('keeps waiting when an invalid api-listen definition is posted, and runs once a valid one arrives', async () => {
    h.ipfs.retrieve.mockResolvedValue(
      definition({ logistics: { send: { type: 'api-listen', args: {} } } } as any),
    );

    const { done } = await start();
    await vi.waitFor(() =>
      expect(statuses.at(-1)?.status).toBe('waiting-for-job-definition'),
    );

    const postDef = (body: unknown) =>
      fetch(`${origin()}/job-definition`, {
        method: 'POST',
        headers: { authorization: 'owner', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Invalid schema, invalid dependency plan, and unsupported TEE are rejected
    // with 400 without killing the waiting reservation.
    expect((await postDef({ version: '0.1', ops: 'nope' })).status).toBe(400);
    expect(
      (
        await postDef(
          definition({
            ops: [
              {
                type: 'container/run',
                id: 'work',
                args: { image: 'ubuntu' },
                execution: { depends_on: ['missing'] },
              },
            ],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await postDef(
          definition({
            ops: [
              {
                type: 'container/run',
                id: 'work',
                args: { image: 'ubuntu', trusted_execution_env: 'SEV-SNP' },
              },
            ],
          }),
        )
      ).status,
    ).toBe(400);

    expect(h.run).not.toHaveBeenCalled();
    expect(last()).toMatchObject({
      status: 'waiting-for-job-definition',
      running: true,
    });

    // A subsequent valid definition is accepted and runs normally.
    expect((await postDef(definition())).status).toBe(202);
    await done;

    expect(h.run).toHaveBeenCalledOnce();
    expect(last()).toMatchObject({ phase: 'success' });
  });

  it('accepts POST /job-definition to start an api-listen reservation and update it mid-job', async () => {
    h.ipfs.retrieve.mockResolvedValue(
      definition({ logistics: { send: { type: 'api-listen', args: {} } } } as any),
    );

    const seenImages: string[] = [];
    let call = 0;
    h.run.mockImplementation(
      async (_flow: Flow, op: any, controller: AbortController, emitter: EventEmitter) => {
        call++;
        seenImages.push(op.args.image);
        emitter.emit('start');
        if (call === 1 && !controller.signal.aborted) {
          await new Promise<void>((resolve) =>
            controller.signal.addEventListener('abort', () => resolve(), { once: true }),
          );
        }
        emitter.emit('exit', { exitCode: 0 });
        emitter.emit('end');
      },
    );

    const { done } = await start();
    await vi.waitFor(() =>
      expect(statuses.at(-1)?.status).toBe('waiting-for-job-definition'),
    );

    const postDef = (body: unknown) =>
      fetch(`${origin()}/job-definition`, {
        method: 'POST',
        headers: { authorization: 'owner', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Invalid POST while waiting returns 400 and keeps waiting.
    expect((await postDef({ version: '0.1', ops: 'bad' })).status).toBe(400);
    expect(last()).toMatchObject({ status: 'waiting-for-job-definition', running: true });

    // Valid POST delivers the initial definition and starts revision 1.
    const firstDef = definition({
      ops: [{ type: 'container/run', id: 'v1', args: { image: 'alpine:1' } }],
    });
    expect((await postDef(firstDef)).status).toBe(202);
    await vi.waitFor(() => expect(seenImages).toEqual(['alpine:1']));

    // A second POST mid-job replaces revision 1 with revision 2.
    const secondDef = definition({
      ops: [{ type: 'container/run', id: 'v2', args: { image: 'alpine:2' } }],
    });
    expect((await postDef(secondDef)).status).toBe(202);

    await done;

    expect(seenImages).toEqual(['alpine:1', 'alpine:2']);
    expect(last()).toMatchObject({ phase: 'success' });
    const pinned = h.ipfs.pin.mock.calls[0][0] as {
      opStates: Array<{ operationId: string }>;
      revisions?: Array<{ opStates: Array<{ operationId: string }> }>;
    };
    expect(pinned.revisions).toHaveLength(1);
    expect(pinned.revisions?.[0].opStates[0].operationId).toBe('v1');
    expect(pinned.opStates[0].operationId).toBe('v2');
  });

  it('ends a waiting api-listen reservation cleanly on POST /stop', async () => {
    h.ipfs.retrieve.mockResolvedValue(
      definition({ logistics: { send: { type: 'api-listen', args: {} } } } as any),
    );

    const { done } = await start();
    await vi.waitFor(() =>
      expect(statuses.at(-1)?.status).toBe('waiting-for-job-definition'),
    );

    const stopRes = await fetch(`${origin()}/stop`, {
      method: 'POST',
      headers: { authorization: 'owner' },
    });
    expect(stopRes.status).toBe(200);
    await done;

    expect(h.run).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ phase: 'stopped', running: false });
  });

  it('fetches an api definition signed by the node', async () => {
    h.ipfs.retrieve.mockResolvedValue(
      definition({
        logistics: { send: { type: 'api', args: { endpoint: 'https://poster/%%global.job%%' } } },
      } as any),
    );
    const realFetch = globalThis.fetch;
    const posterFetch = vi.fn(async () => Response.json(definition()));
    vi.stubGlobal('fetch', posterFetch);

    try {
      await (await start()).done;
    } finally {
      vi.stubGlobal('fetch', realFetch);
    }

    const [url, init] = posterFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://poster/${job}`);
    expect(new Headers(init.headers).get('Authorization')).toBe('node-signature');
    expect(h.run).toHaveBeenCalledOnce();
  });

  it('delivers the result to the poster and pins only the outcome', async () => {
    h.ipfs.retrieve.mockResolvedValue(
      definition({
        logistics: { receive: { type: 'api', args: { endpoint: 'https://poster/result' } } },
      } as any),
    );
    const realFetch = globalThis.fetch;
    const posterFetch = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', posterFetch);

    try {
      await (await start()).done;
    } finally {
      vi.stubGlobal('fetch', realFetch);
    }

    const [url, init] = posterFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://poster/result');
    expect(JSON.parse(init.body as string)).toMatchObject({ status: 'success' });
    expect(h.ipfs.pin).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success', opStates: [] }),
    );
    // Held open for the node while the poster was being handed the result.
    expect(statuses.some((s) => s.status === 'waiting-for-result' && s.running)).toBe(true);
  });

  it('resumes a job a sidecar restart interrupted, without resolving it again', async () => {
    const flow = createInitialFlow(job, PROJECT, definition(), definition().ops, 'running', 1);
    fs.writeFileSync(
      path.join(dataDir, 'job.json'),
      JSON.stringify({ flows: { [job]: flow } }),
    );

    await (await start()).done;

    expect(h.ipfs.retrieve).not.toHaveBeenCalled();
    expect(h.run).toHaveBeenCalledOnce();
    expect(last()).toMatchObject({ phase: 'success', result: { ipfsHash: 'QmResult' } });
    // Taken up where it was, not started again.
    const records = readJson<{ flows: Record<string, Flow> }>(path.join(dataDir, 'job.json'))!;
    expect(records.flows[job].state.startTime).toBe(1);
  });

  it('only reports a job that was over before a restart', async () => {
    const flow = createInitialFlow(job, PROJECT, definition(), definition().ops, 'success', 1);
    flow.state.endTime = 2;
    fs.writeFileSync(
      path.join(dataDir, 'job.json'),
      JSON.stringify({ flows: { [job]: flow } }),
    );

    await (await start()).done;

    expect(h.run).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ phase: 'success', result: { ipfsHash: 'QmResult' } });
  });

  it('reports a result it could not publish', async () => {
    h.ipfs.pin.mockRejectedValue(new Error('gateway down'));

    await (await start()).done;

    expect(last().result).toEqual({
      error: 'Failed to publish the job result: gateway down',
    });
  });

  it('stops itself on the poster’s stop, as at its expiry', async () => {
    h.run.mockImplementation(operation({ untilStopped: true }));
    const { done } = await start();
    await vi.waitFor(() => expect(h.run).toHaveBeenCalled());

    const response = await fetch(`${origin()}/stop`, {
      method: 'POST',
      headers: { authorization: 'owner' },
    });
    expect(response.status).toBe(200);
    await done;

    expect(last()).toMatchObject({ phase: 'success', result: { ipfsHash: 'QmResult' } });
  });

  describe('the expiry backstop', () => {
    /**
     * The job onchain, running since a time that puts its deadline `inMs`
     * away. `timeStart` and `timeout` are bigints, as their number | bigint
     * types allow: a sum that takes them as they are throws.
     */
    const running = (inMs: number, fields: Record<string, unknown> = {}) => ({
      project: PROJECT,
      node: NODE,
      ipfsJob: 'QmDefinition',
      state: JobState.RUNNING,
      timeStart: BigInt(Math.floor((Date.now() + inMs) / 1000) - 3600),
      timeout: 3600n,
      ...fields,
    });
    const logged = (text: string) =>
      (console.log as any).mock.calls.some(([message]: [string]) =>
        String(message).includes(text),
      );

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      h.run.mockImplementation(operation({ untilStopped: true }));
    });

    it('stops a job the node did not stop at its expiry, as expired', async () => {
      h.getJob.mockResolvedValue(running(60_000));
      // The deadline, on the whole second the run started at, and the margin
      // left the node. Taken from the clock: waiting for the run moves it.
      const stopsAt = Math.floor((Date.now() + 60_000) / 1000) * 1000 + 120_000;
      const { done } = await start();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalled());

      await vi.advanceTimersByTimeAsync(stopsAt - Date.now() - 1_000);
      expect(logged('missed the expiry')).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;

      expect(h.getJob).toHaveBeenCalledTimes(2);
      expect(logged(`The node missed the expiry of job ${job}`)).toBe(true);
      expect(last()).toMatchObject({ phase: 'success', result: { ipfsHash: 'QmResult' } });
    });

    it('follows a timeout extension instead of stopping the job', async () => {
      h.getJob.mockResolvedValueOnce(running(60_000));
      const extended = running(60_000, { timeout: 7200n });
      h.getJob.mockResolvedValue(extended);
      const { done } = await start();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalled());

      await vi.advanceTimersByTimeAsync(180_000);
      expect(h.getJob).toHaveBeenCalledTimes(2);
      expect(last()).toMatchObject({ running: true });

      // The new deadline.
      await vi.advanceTimersByTimeAsync(3_600_000);
      await done;
      expect(h.getJob).toHaveBeenCalledTimes(3);
      expect(logged('missed the expiry')).toBe(true);
    });

    it('does not take a failed read at the deadline for an expiry', async () => {
      h.getJob.mockResolvedValueOnce(running(0));
      h.getJob.mockRejectedValue(new Error('rpc down'));
      const { done } = await start();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalled());

      // The margin, and the reads tried again.
      await vi.advanceTimersByTimeAsync(120_000 + 10_000);
      expect(h.getJob).toHaveBeenCalledTimes(4);
      expect(last()).toMatchObject({ running: true });
      expect(logged('missed the expiry')).toBe(false);

      // Read again later, and stopped then.
      h.getJob.mockResolvedValue(running(0));
      await vi.advanceTimersByTimeAsync(60_000);
      await done;
      expect(logged('missed the expiry')).toBe(true);
    });

    it('stops a job that is over onchain by its deadline', async () => {
      h.getJob.mockResolvedValueOnce(running(0));
      h.getJob.mockResolvedValue(running(0, { state: JobState.STOPPED }));
      const { done } = await start();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalled());

      await vi.advanceTimersByTimeAsync(120_000);
      await done;

      expect(logged(`Job ${job} is over onchain (STOPPED)`)).toBe(true);
      expect(last()).toMatchObject({
        opStates: [{ operationId: 'work', status: 'stopped' }],
        result: { ipfsHash: 'QmResult' },
      });
    });

    it('has none for a job not running onchain yet', async () => {
      h.getJob.mockResolvedValue(running(0, { timeStart: 0n }));
      await start();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalled());

      await vi.advanceTimersByTimeAsync(24 * 3_600_000);
      expect(h.getJob).toHaveBeenCalledOnce();
      expect(last()).toMatchObject({ running: true });
    });

    it('has none for an inline run', async () => {
      kind = 'inline';
      seed({ definition: definition(), project: NODE, host: NODE });
      await start();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalled());

      await vi.advanceTimersByTimeAsync(24 * 3_600_000);
      expect(h.getJob).not.toHaveBeenCalled();
      expect(last()).toMatchObject({ running: true });
    });
  });

  describe('an inline run', () => {
    beforeEach(() => {
      kind = 'inline';
      seed({ definition: definition(), project: NODE, host: NODE });
    });

    it('runs the definition in its seed and hands the state back, nothing published', async () => {
      await (await start()).done;

      expect(h.getJob).not.toHaveBeenCalled();
      expect(h.ipfs.retrieve).not.toHaveBeenCalled();
      expect(h.run).toHaveBeenCalledOnce();
      expect(h.ipfs.pin).not.toHaveBeenCalled();
      expect(last()).toMatchObject({
        phase: 'success',
        running: false,
        result: { state: expect.objectContaining({ status: 'success' }) },
      });
      expect(last().result).not.toHaveProperty('ipfsHash');
    });

    it('serves no job API and publishes none: it has no poster', async () => {
      await (await start()).done;

      expect(h.orchestration.runFlowContainer).not.toHaveBeenCalled();
      expect(
        (console.log as any).mock.calls.some(([message]: [string]) =>
          String(message).startsWith('Job API listening'),
        ),
      ).toBe(false);
    });

    it('hands back a definition that does not validate as a failed state', async () => {
      seed({ definition: { version: '0.1', ops: 'not ops' } as any, project: NODE, host: NODE });

      await (await start()).done;

      expect(h.run).not.toHaveBeenCalled();
      expect(last()).toMatchObject({
        phase: 'failed',
        result: { state: expect.objectContaining({ status: 'validation-error' }) },
      });
    });

    it('fails a run whose seed carries no definition', async () => {
      seed();

      await (await start()).done;

      expect(h.run).not.toHaveBeenCalled();
      expect(last()).toMatchObject({ phase: 'failed', running: false });
      expect(last().errors.join()).toContain('carries no definition');
    });
  });

  describe('mid-job definition updates (POST /job-definition)', () => {
    const putDefinition = (body: unknown, auth = 'owner') =>
      fetch(`${origin()}/job-definition`, {
        method: 'POST',
        headers: {
          authorization: auth,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });

    const SSH_KEY_A =
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a';
    const SSH_KEY_B =
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKk3K5F6s2u6tY3u6f2gT3j6p7q8r9s0t1u2v3w4x5y6 user-b';
    const sshKeyNamed = (suffix: string) =>
      SSH_KEY_A.replace('VTq5 user-a', `VTq${suffix} user-${suffix}`);
    const authorizeSshKey = (sshPublicKey: string) =>
      fetch(`${origin()}/ssh/authorize`, {
        method: 'POST',
        headers: { authorization: 'owner', 'content-type': 'application/json' },
        body: JSON.stringify({ sshPublicKey }),
      });

    it('stops active ops, starts a fresh TaskManager, and stores prior revisions under state.revisions in the final IPFS result', async () => {
      const seenImages: string[] = [];
      let call = 0;
      h.run.mockImplementation(
        async (_flow: Flow, op: any, controller: AbortController, emitter: EventEmitter) => {
          call++;
          seenImages.push(op.args.image);
          emitter.emit('start');
          // First two revisions stay running until updated; third completes on its own.
          if (call < 3 && !controller.signal.aborted) {
            await new Promise<void>((resolve) =>
              controller.signal.addEventListener('abort', () => resolve(), { once: true }),
            );
          }
          emitter.emit('exit', { exitCode: 0 });
          emitter.emit('end');
        },
      );

      h.ipfs.retrieve.mockResolvedValue(
        definition({
          ops: [{ type: 'container/run', id: 'work', args: { image: 'app:v1' } }],
        }),
      );

      const { done } = await start();
      await vi.waitFor(() => expect(seenImages).toEqual(['app:v1']));

      const v2 = definition({
        ops: [{ type: 'container/run', id: 'work', args: { image: 'app:v2' } }],
      });
      const res1 = await putDefinition(v2);
      expect(res1.status).toBe(202);

      await vi.waitFor(() => expect(seenImages).toEqual(['app:v1', 'app:v2']));
      // GET /job-definition reflects the updated definition immediately.
      const currentDefRes = await fetch(`${origin()}/job-definition`, {
        headers: { authorization: 'owner' },
      });
      expect(currentDefRes.status).toBe(200);
      expect(JSON.parse(await currentDefRes.text())).toEqual(v2);

      const v3 = definition({
        ops: [{ type: 'container/run', id: 'work', args: { image: 'app:v3' } }],
      });
      const res2 = await putDefinition(v3);
      expect(res2.status).toBe(202);

      await done;
      expect(seenImages).toEqual(['app:v1', 'app:v2', 'app:v3']);

      const pinned = h.ipfs.pin.mock.calls[0][0] as {
        status: string;
        opStates: Array<{ operationId: string; status: string }>;
        revisions?: Array<{ opStates: Array<{ operationId: string; status: string }> }>;
      };
      expect(pinned.status).toBe('success');
      expect(
        pinned.opStates.map(({ operationId, status }) => ({ operationId, status })),
      ).toEqual([{ operationId: 'work', status: 'success' }]);
      expect(
        pinned.revisions?.map((rev) =>
          rev.opStates.map(({ operationId, status }) => ({ operationId, status })),
        ),
      ).toEqual([
        [{ operationId: 'work', status: 'stopped' }],
        [{ operationId: 'work', status: 'stopped' }],
      ]);
    });

    it('rejects invalid definitions (schema or execution plan) without disrupting the running job', async () => {
      h.run.mockImplementation(operation({ untilStopped: true }));
      const { done } = await start();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());

      // Schema failure
      const badSchema = await putDefinition({ version: '0.1', ops: 'nope' });
      expect(badSchema.status).toBe(400);

      // Execution-plan failure (missing dependency)
      const badDeps = await putDefinition(
        definition({
          ops: [
            {
              type: 'container/run',
              id: 'work',
              args: { image: 'ubuntu' },
              execution: { depends_on: ['missing-op'] },
            },
          ],
        }),
      );
      expect(badDeps.status).toBe(400);

      // TEE requested without node TEE support
      const badTee = await putDefinition(
        definition({
          ops: [
            {
              type: 'container/run',
              id: 'work',
              args: { image: 'ubuntu', trusted_execution_env: 'SEV-SNP' },
            },
          ],
        }),
      );
      expect(badTee.status).toBe(400);

      // Keys over the limit once the keys granted mid-job are carried over
      for (const suffix of 'CDEFGHIJKL') {
        expect((await authorizeSshKey(sshKeyNamed(suffix))).status).toBe(201);
      }
      const tooManyKeys = await putDefinition(
        definition({ ssh: { public_keys: [SSH_KEY_B] } }),
      );
      expect(tooManyKeys.status).toBe(400);
      expect(await tooManyKeys.json()).toMatchObject({
        error: expect.stringContaining('at most 10'),
      });

      // Running op was never aborted or restarted.
      expect(h.run).toHaveBeenCalledOnce();
      stopNow('stopped');
      await done;
    });

    it('rejects concurrent updates while a swap is in progress', async () => {
      let releaseTeardown!: () => void;
      const teardownBlocked = new Promise<void>((resolve) => {
        releaseTeardown = resolve;
      });
      let calls = 0;
      h.run.mockImplementation(
        async (_flow: Flow, _op: any, controller: AbortController, emitter: EventEmitter) => {
          calls++;
          emitter.emit('start');
          if (calls === 1) {
            await new Promise<void>((resolve) =>
              controller.signal.addEventListener('abort', () => resolve(), { once: true }),
            );
            await teardownBlocked;
          }
          emitter.emit('exit', { exitCode: 0 });
          emitter.emit('end');
        },
      );

      const { done } = await start();
      await vi.waitFor(() => expect(calls).toBe(1));

      const first = await putDefinition(
        definition({ ops: [{ type: 'container/run', id: 'v2', args: { image: 'ubuntu' } }] }),
      );
      expect(first.status).toBe(202);

      const second = await putDefinition(
        definition({ ops: [{ type: 'container/run', id: 'v3', args: { image: 'ubuntu' } }] }),
      );
      expect(second.status).toBe(409);

      releaseTeardown();
      await done;
    });

    it('keeps SSH keys granted through the API and follows the definition keys the update changes', async () => {
      let calls = 0;
      h.run.mockImplementation(
        async (_flow: Flow, _op: any, controller: AbortController, emitter: EventEmitter) => {
          calls++;
          emitter.emit('start');
          if (!controller.signal.aborted) {
            await new Promise<void>((resolve) =>
              controller.signal.addEventListener('abort', () => resolve(), { once: true }),
            );
          }
          emitter.emit('exit', { exitCode: 0 });
          emitter.emit('end');
        },
      );

      h.ipfs.retrieve.mockResolvedValue(
        definition({ ssh: { public_keys: [SSH_KEY_A] } }),
      );

      const { done } = await start();
      await vi.waitFor(() => expect(calls).toBe(1));
      const apiKey = sshKeyNamed('C');
      expect((await authorizeSshKey(apiKey)).status).toBe(201);

      // Replace with a definition specifying a different SSH key.
      const res = await putDefinition(
        definition({
          ssh: { public_keys: [SSH_KEY_B] },
          ops: [{ type: 'container/run', id: 'work-v2', args: { image: 'ubuntu' } }],
        }),
      );
      expect(res.status).toBe(202);
      await vi.waitFor(() => expect(calls).toBe(2));

      const keysRes = await fetch(`${origin()}/ssh/keys`, {
        headers: { authorization: 'owner' },
      });
      expect(keysRes.status).toBe(200);
      // The key granted through the API stays; the definition's key follows
      // the new definition.
      expect(await keysRes.json()).toMatchObject({
        keys: [{ sshPublicKey: apiKey }, { sshPublicKey: SSH_KEY_B }],
      });

      stopNow('stopped');
      await done;
    });

    it('keeps private Docker images and job volumes across updates and cleans them up at job finish', async () => {
      let calls = 0;
      h.run.mockImplementation(
        async (_flow: Flow, op: any, controller: AbortController, emitter: EventEmitter) => {
          emitter.emit('start');
          if (op.type === 'container/run') {
            calls++;
            if (calls === 1 && !controller.signal.aborted) {
              await new Promise<void>((resolve) =>
                controller.signal.addEventListener('abort', () => resolve(), { once: true }),
              );
            }
          }
          emitter.emit('exit', { exitCode: 0 });
          emitter.emit('end');
        },
      );
      h.orchestration.hasVolume.mockResolvedValue(true);

      h.ipfs.retrieve.mockResolvedValue(
        definition({
          ops: [
            { type: 'container/create-volume', id: 'vol-op', args: { name: 'cache' } },
            {
              type: 'container/run',
              id: 'work',
              args: {
                image: 'private.reg/app:v1',
                authentication: {
                  docker: { server: 'private.reg', username: 'u', password: 'p' },
                },
              },
            },
          ],
        }),
      );

      const { done } = await start();
      await vi.waitFor(() => expect(calls).toBe(1));

      const res = await putDefinition(
        definition({
          ops: [
            {
              type: 'container/run',
              id: 'work',
              args: {
                image: 'private.reg/app:v2',
                authentication: {
                  docker: { server: 'private.reg', username: 'u', password: 'p' },
                },
              },
            },
          ],
        }),
      );
      expect(res.status).toBe(202);

      // Nothing deleted mid-job; both revisions' resources cleaned up once done.
      await done;
      expect(h.orchestration.deleteVolume).toHaveBeenCalledWith(`${job}-cache`);
      expect(h.orchestration.deleteImage).toHaveBeenCalledWith('private.reg/app:v1');
      expect(h.orchestration.deleteImage).toHaveBeenCalledWith('private.reg/app:v2');
    });

    it.each([
      { reason: 'stopped', opStatus: 'stopped', flag: 'jobStopped', phase: 'success' },
      { reason: 'expired', opStatus: 'success', flag: 'jobExpired', phase: 'success' },
      { reason: 'quit', opStatus: 'failed', flag: 'hostShutDown', phase: 'failed' },
    ])(
      'ends as a $reason stop, without starting the replacement, when it lands during update teardown',
      async ({ reason, opStatus, flag, phase }) => {
        let releaseTeardown!: () => void;
        const teardownBlocked = new Promise<void>((resolve) => {
          releaseTeardown = resolve;
        });
        let calls = 0;
        h.run.mockImplementation(
          async (_flow: Flow, _op: any, controller: AbortController, emitter: EventEmitter) => {
            calls++;
            emitter.emit('start');
            await new Promise<void>((resolve) =>
              controller.signal.addEventListener('abort', () => resolve(), { once: true }),
            );
            await teardownBlocked;
            emitter.emit('exit', { exitCode: 0 });
            emitter.emit('end');
          },
        );

        const { done } = await start();
        await vi.waitFor(() => expect(calls).toBe(1));

        const res = await putDefinition(
          definition({ ops: [{ type: 'container/run', id: 'v2', args: { image: 'ubuntu' } }] }),
        );
        expect(res.status).toBe(202);

        // The stop lands while the replaced revision is still tearing down.
        const dbPath = path.join(dataDir, 'job.json');
        const workDiagnostics = () =>
          JSON.parse(fs.readFileSync(dbPath, 'utf8')).flows[job].state.opStates[0].diagnostics
            .reason;
        stopNow(reason);
        await vi.waitFor(() => expect(workDiagnostics()).toMatchObject({ [flag]: true }));
        releaseTeardown();
        await done;

        expect(calls).toBe(1);
        const pinned = h.ipfs.pin.mock.calls[0][0] as {
          opStates: Array<{ operationId: string; status: string }>;
          revisions?: unknown;
        };
        expect(pinned.opStates).toEqual([
          expect.objectContaining({ operationId: 'work', status: opStatus }),
        ]);
        expect(pinned.revisions).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(dbPath, 'utf8')).pendingDefinitions[job]).toBeUndefined();
        expect(last()).toMatchObject({
          phase,
          running: false,
          result: { ipfsHash: 'QmResult' },
        });
      },
    );

    it('resumes the updated definition and preserves archived opStates across a sidecar restart', async () => {
      let calls = 0;
      h.run.mockImplementation(
        async (_flow: Flow, _op: any, controller: AbortController, emitter: EventEmitter) => {
          calls++;
          emitter.emit('start');
          if (calls <= 2 && !controller.signal.aborted) {
            await new Promise<void>((resolve) =>
              controller.signal.addEventListener('abort', () => resolve(), { once: true }),
            );
          }
          emitter.emit('exit', { exitCode: 0 });
          emitter.emit('end');
        },
      );

      await start();
      await vi.waitFor(() => expect(calls).toBe(1));

      const v2 = definition({
        ops: [{ type: 'container/run', id: 'work', args: { image: 'app:v2' } }],
      });
      expect((await putDefinition(v2)).status).toBe(202);
      await vi.waitFor(() => expect(calls).toBe(2));

      // Snapshot job.json as it sits on the volume while v2 is running (what a
      // SIGTERM/crash leaves behind before finish() ever runs).
      const dbPath = path.join(dataDir, 'job.json');
      const midV2Snapshot = fs.readFileSync(dbPath, 'utf8');

      await runtime!.close();
      runtime = undefined;

      // Restore the mid-v2 volume state and start a fresh sidecar on the same dataDir.
      fs.writeFileSync(dbPath, midV2Snapshot);
      const stop2 = new Promise<string>((resolve) => (stopNow = resolve));
      h.host.waitForStop = vi.fn(() => stop2);
      const seenAfterRestart: string[] = [];
      h.run.mockImplementation(
        async (_flow: Flow, op: any, _controller: AbortController, emitter: EventEmitter) => {
          seenAfterRestart.push(op.args.image);
          emitter.emit('start');
          emitter.emit('exit', { exitCode: 0 });
          emitter.emit('end');
        },
      );

      h.ipfs.pin.mockClear();
      const restarted = await start();
      await restarted.done;

      expect(seenAfterRestart).toEqual(['app:v2']);
      const pinned = h.ipfs.pin.mock.calls[0][0] as {
        status: string;
        opStates: Array<{ operationId: string; status: string }>;
        revisions?: Array<{ opStates: Array<{ operationId: string; status: string }> }>;
      };
      expect(pinned.status).toBe('success');
      expect(
        pinned.opStates.map(({ operationId, status }) => ({ operationId, status })),
      ).toEqual([{ operationId: 'work', status: 'success' }]);
      expect(
        pinned.revisions?.map((rev) =>
          rev.opStates.map(({ operationId, status }) => ({ operationId, status })),
        ),
      ).toEqual([[{ operationId: 'work', status: 'stopped' }]]);
    });

    it('recovers cleanly when the sidecar restarts mid-teardown after POST /job-definition', async () => {
      const v1 = definition({
        ssh: { public_keys: [SSH_KEY_A] },
        ops: [
          { type: 'container/create-volume', id: 'vol', args: { name: 'shared' } },
          {
            type: 'container/run',
            id: 'work',
            args: { image: 'app:v1' },
          },
        ],
      });
      h.ipfs.retrieve.mockResolvedValue(v1);

      let releaseV1Teardown!: () => void;
      const v1TeardownBlocked = new Promise<void>((resolve) => {
        releaseV1Teardown = resolve;
      });
      const v1Running = new Promise<void>((resolve) => {
        h.run.mockImplementation(
          async (_flow: Flow, op: any, controller: AbortController, emitter: EventEmitter) => {
            emitter.emit('start');
            if (op.type === 'container/run' && op.args.image === 'app:v1') {
              resolve();
              if (!controller.signal.aborted) {
                await new Promise<void>((onAbort) =>
                  controller.signal.addEventListener('abort', () => onAbort(), { once: true }),
                );
              }
              await v1TeardownBlocked;
            }
            emitter.emit('exit', { exitCode: 0 });
            emitter.emit('end');
          },
        );
      });

      await start();
      await v1Running;

      const v2 = definition({
        ssh: { public_keys: [SSH_KEY_B] },
        ops: [{ type: 'container/run', id: 'work', args: { image: 'app:v2' } }],
      });
      expect((await putDefinition(v2)).status).toBe(202);

      // Mid-teardown, job.json still holds v1 as the live flow and v2 as the
      // pending update: what a sidecar crashing right now would leave behind.
      const dbPath = path.join(dataDir, 'job.json');
      const midTeardownSnapshot = fs.readFileSync(dbPath, 'utf8');
      const snapshotData = JSON.parse(midTeardownSnapshot);
      expect(snapshotData.flows[job].jobDefinition).toEqual(v1);
      expect(snapshotData.flows[job].revisions).toBeUndefined();
      expect(snapshotData.pendingDefinitions[job]).toEqual(v2);

      // Tear down the first runtime instance, then restore the mid-teardown disk state.
      const firstClose = runtime!.close();
      releaseV1Teardown();
      await firstClose;
      runtime = undefined;

      fs.writeFileSync(dbPath, midTeardownSnapshot);
      const stop2 = new Promise<string>((resolve) => (stopNow = resolve));
      h.host.waitForStop = vi.fn(() => stop2);
      h.stop.mockClear();

      const seenAfterRestart: string[] = [];
      h.run.mockImplementation(
        async (_flow: Flow, op: any, _controller: AbortController, emitter: EventEmitter) => {
          seenAfterRestart.push(op.args.image);
          emitter.emit('start');
          emitter.emit('exit', { exitCode: 0 });
          emitter.emit('end');
        },
      );

      h.ipfs.pin.mockClear();
      const restarted = await start();
      await restarted.done;

      // Lingering v1 container was stopped (volume op skipped), and v2 ran instead of v1.
      const stoppedOps = h.stop.mock.calls.map(([, op]) => (op as { id: string }).id);
      expect(stoppedOps).toContain('work');
      expect(stoppedOps).not.toContain('vol');
      expect(seenAfterRestart).toEqual(['app:v2']);

      const pinned = h.ipfs.pin.mock.calls[0][0] as {
        status: string;
        opStates: Array<{ operationId: string; status: string }>;
        revisions?: Array<{
          opStates: Array<{ operationId: string; status: string; endTime: number | null }>;
        }>;
      };
      expect(pinned.status).toBe('success');
      expect(
        pinned.opStates.map(({ operationId, status }) => ({ operationId, status })),
      ).toEqual([{ operationId: 'work', status: 'success' }]);
      expect(pinned.revisions).toHaveLength(1);
      expect(pinned.revisions?.[0].opStates[1]).toMatchObject({
        operationId: 'work',
        status: 'stopped',
        endTime: expect.any(Number),
      });

      const finalData = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      expect(finalData.pendingDefinitions[job]).toBeUndefined();
      expect(finalData.sshKeyGrants[job]).toEqual([{ sshPublicKey: SSH_KEY_B }]);
    });
  });

  describe('stay_alive', () => {
    const putDefinition = (body: unknown) =>
      fetch(`${origin()}/job-definition`, {
        method: 'POST',
        headers: { authorization: 'owner', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const postStop = () =>
      fetch(`${origin()}/stop`, {
        method: 'POST',
        headers: { authorization: 'owner' },
      });

    it('keeps the job alive after a failing op exits, allows POST /job-definition to deploy a fix, and respects the new stay_alive flag', async () => {
      const seenImages: string[] = [];
      h.run.mockImplementation(
        async (_flow: Flow, op: any, _controller: AbortController, emitter: EventEmitter) => {
          seenImages.push(op.args.image);
          emitter.emit('start');
          emitter.emit('exit', { exitCode: op.args.image === 'app:broken' ? 1 : 0 });
          emitter.emit('end');
        },
      );

      h.ipfs.retrieve.mockResolvedValue(
        definition({
          stay_alive: true,
          ops: [{ type: 'container/run', id: 'work', args: { image: 'app:broken' } }],
        }),
      );

      let finished = false;
      const { done } = await start();
      void done.then(() => {
        finished = true;
      });

      await vi.waitFor(() => expect(seenImages).toEqual(['app:broken']));
      await new Promise((resolve) => setImmediate(resolve));

      // Broken op did not end or rotate the job; API stays live.
      expect(finished).toBe(false);
      expect(h.ipfs.pin).not.toHaveBeenCalled();
      const opsRes = await fetch(`${origin()}/ops`, {
        headers: { authorization: 'owner' },
      });
      expect(opsRes.status).toBe(200);

      // Push a fixed revision that keeps stay_alive: true -> stays parked after finishing.
      const v2 = definition({
        stay_alive: true,
        ops: [{ type: 'container/run', id: 'work', args: { image: 'app:fixed-stay' } }],
      });
      expect((await putDefinition(v2)).status).toBe(202);
      await vi.waitFor(() => expect(seenImages).toEqual(['app:broken', 'app:fixed-stay']));
      await new Promise((resolve) => setImmediate(resolve));
      expect(finished).toBe(false);
      expect(h.ipfs.pin).not.toHaveBeenCalled();

      // Push a revision with stay_alive omitted -> finishes automatically once its op exits.
      const v3 = definition({
        ops: [{ type: 'container/run', id: 'work', args: { image: 'app:final' } }],
      });
      expect((await putDefinition(v3)).status).toBe(202);

      await done;
      expect(seenImages).toEqual(['app:broken', 'app:fixed-stay', 'app:final']);
      expect(last()).toMatchObject({
        phase: 'success',
        running: false,
        exitCode: 0,
        result: { ipfsHash: 'QmResult' },
      });

      const pinned = h.ipfs.pin.mock.calls[0][0] as {
        status: string;
        revisions?: Array<{ opStates: Array<{ operationId: string; status: string }> }>;
      };
      expect(pinned.status).toBe('success');
      expect(
        pinned.revisions?.map((rev) =>
          rev.opStates.map(({ operationId, status }) => ({ operationId, status })),
        ),
      ).toEqual([
        [{ operationId: 'work', status: 'failed' }],
        [{ operationId: 'work', status: 'success' }],
      ]);
    });

    it('keeps a pure reserve job (ops: [], stay_alive: true) alive until POST /stop', async () => {
      h.ipfs.retrieve.mockResolvedValue(definition({ stay_alive: true, ops: [] }));

      let finished = false;
      const { done } = await start();
      void done.then(() => {
        finished = true;
      });

      await vi.waitFor(() => expect(h.ipfs.retrieve).toHaveBeenCalledOnce());
      await new Promise((resolve) => setImmediate(resolve));

      expect(finished).toBe(false);
      expect(h.run).not.toHaveBeenCalled();
      expect(h.ipfs.pin).not.toHaveBeenCalled();

      const defRes = await fetch(`${origin()}/job-definition`, {
        headers: { authorization: 'owner' },
      });
      expect(defRes.status).toBe(200);
      expect(JSON.parse(await defRes.text())).toMatchObject({
        stay_alive: true,
        ops: [],
      });

      expect((await postStop()).status).toBe(200);
      await done;

      expect(last()).toMatchObject({
        phase: 'success',
        running: false,
        exitCode: 0,
        result: { ipfsHash: 'QmResult' },
      });
    });

    it('allows restarting a failed op over the job API while parked, then ends cleanly on POST /stop', async () => {
      let attempt = 0;
      h.run.mockImplementation(
        async (_flow: Flow, _op: any, _controller: AbortController, emitter: EventEmitter) => {
          attempt++;
          emitter.emit('start');
          emitter.emit('exit', { exitCode: attempt === 1 ? 1 : 0 });
          emitter.emit('end');
        },
      );

      h.ipfs.retrieve.mockResolvedValue(
        definition({
          stay_alive: true,
          ops: [
            {
              type: 'container/run',
              id: 'work',
              args: { image: 'ubuntu' },
              execution: { group: 'main' },
            },
          ],
        }),
      );

      const { done } = await start();
      await vi.waitFor(() => expect(attempt).toBe(1));
      await new Promise((resolve) => setImmediate(resolve));

      const restartRes = await fetch(`${origin()}/group/main/operation/work/restart`, {
        method: 'POST',
        headers: { authorization: 'owner' },
      });
      expect(restartRes.status).toBe(202);
      await vi.waitFor(() => expect(attempt).toBe(2));
      await new Promise((resolve) => setImmediate(resolve));
      expect(h.ipfs.pin).not.toHaveBeenCalled();

      expect((await postStop()).status).toBe(200);
      await done;

      expect(last()).toMatchObject({
        phase: 'success',
        running: false,
        exitCode: 0,
        result: { ipfsHash: 'QmResult' },
      });
    });

    it('recovers cleanly across a sidecar restart while parked in stay_alive without re-running finished ops', async () => {
      h.ipfs.retrieve.mockResolvedValue(
        definition({
          stay_alive: true,
          ops: [{ type: 'container/run', id: 'work', args: { image: 'app:v1' } }],
        }),
      );

      await start();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
      await new Promise((resolve) => setImmediate(resolve));

      const dbPath = path.join(dataDir, 'job.json');
      const parkedSnapshot = fs.readFileSync(dbPath, 'utf8');
      const parsed = JSON.parse(parkedSnapshot);
      expect(parsed.flows[job].state.status).toBe('running');
      expect(parsed.flows[job].state.endTime).toBeNull();
      expect(parsed.flows[job].state.opStates[0].status).toBe('success');

      await runtime!.close();
      runtime = undefined;

      // Restore the parked volume snapshot and start a new sidecar on the same dataDir.
      fs.writeFileSync(dbPath, parkedSnapshot);
      const stop2 = new Promise<string>((resolve) => (stopNow = resolve));
      h.host.waitForStop = vi.fn(() => stop2);
      h.run.mockClear();
      h.ipfs.pin.mockClear();
      vi.mocked(console.log).mockClear();

      let finished = false;
      const restarted = await start();
      void restarted.done.then(() => {
        finished = true;
      });

      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      // Finished op was NOT re-run, and the sidecar stayed parked in stay_alive.
      expect(h.run).not.toHaveBeenCalled();
      expect(finished).toBe(false);
      expect(h.ipfs.pin).not.toHaveBeenCalled();

      const restartedOps = await fetch(`${origin()}/ops`, {
        headers: { authorization: 'owner' },
      });
      expect(restartedOps.status).toBe(200);
      expect(await restartedOps.json()).toEqual({ work: 'finished' });

      expect((await postStop()).status).toBe(200);
      await restarted.done;

      expect(last()).toMatchObject({
        phase: 'success',
        running: false,
        exitCode: 0,
        result: { ipfsHash: 'QmResult' },
      });
    });
  });

  describe('cloud volume flush communication', () => {
    it('forwards volume flush errors into pinned FlowState.errors and JobRuntimeStatus without overriding workload status', async () => {
      const flushError =
        'Cloud volume "workspace" flush incomplete (queue drained with upload errors; 2 errored upload(s))';
      const unmountSpy = vi
        .spyOn(RcloneMountManager.prototype, 'unmountAll')
        .mockResolvedValueOnce({ errors: [flushError] });

      try {
        const { done } = await start();
        await done;

        expect(h.ipfs.pin).toHaveBeenCalledWith(
          expect.objectContaining({
            status: 'success',
            errors: [flushError],
          }),
        );
        expect(last()).toMatchObject({
          phase: 'success',
          status: 'success',
          running: false,
          exitCode: 0,
          errors: [flushError],
          result: { ipfsHash: 'QmResult' },
        });
      } finally {
        unmountSpy.mockRestore();
      }
    });
  });
});
