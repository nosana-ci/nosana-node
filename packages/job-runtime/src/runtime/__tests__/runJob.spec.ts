import fs from 'fs';
import os from 'os';
import path from 'path';
import type EventEmitter from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import type { Flow, JobDefinition } from '@nosana/sdk';

import { JOB_LABEL, NODE_LABEL } from '@nosana/container-orchestrator';

import type { JobRuntimeSeed, JobRuntimeStatus } from '../../host/contract.js';
import type { ResourceCacheChanges } from '../../resources/records.js';
import { createInitialFlow } from '../../taskManager/helpers/createInitialFlow.js';
import { readJson } from '../../utils/files.js';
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
  orchestration: {} as any,
  orchestrationArgs: [] as unknown[],
  host: {} as any,
  /** Every status written, in order. */
  statuses: [] as unknown[],
}));

vi.mock('@nosana/ipfs', () => ({ createIpfsClient: () => h.ipfs }));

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
      validateHeader: (headers: Record<string, unknown>) =>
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

vi.mock('../../utils/files.js', async (original) => {
  const actual = await original<typeof import('../../utils/files.js')>();
  return {
    ...actual,
    writeJsonAtomic: (file: string, data: unknown) => {
      if (file.endsWith('status.json')) h.statuses.push(data);
      actual.writeJsonAtomic(file, data);
    },
  };
});

vi.mock('../../provider/ContainerProvider.js', async (original) => {
  const actual = await original<typeof import('../../provider/ContainerProvider.js')>();
  return {
    ...actual,
    // The real one, but for the operations' containers.
    ContainerProvider: class extends actual.ContainerProvider {
      runTaskManagerOperation = h.run;
      stopTaskManagerOperation = vi.fn(async () => undefined);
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

const NODE = new PublicKey(Buffer.alloc(32, 7)).toString();
const PROJECT = new PublicKey(Buffer.alloc(32, 9)).toString();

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

  /** The status in the job's directory, as the node reads it. */
  const last = () => readJson<JobRuntimeStatus>(path.join(hostDir, 'status.json'))!;

  beforeEach(() => {
    job = PublicKey.unique().toString();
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
    };
    h.orchestration = {
      name: 'docker',
      pullImage: vi.fn(async () => undefined),
      stopAndDeleteContainer: vi.fn(async () => undefined),
      runFlowContainer: vi.fn(async () => ({ id: 'frpc' })),
      getContainersByLabels: vi.fn(async () => []),
    };
    h.getJob.mockResolvedValue({
      project: new PublicKey(PROJECT),
      node: new PublicKey(NODE),
      ipfsJob: 'QmDefinition',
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
    expect(response.status).toBe(200);
    await done;

    expect(h.run).toHaveBeenCalledOnce();
    expect(last()).toMatchObject({ phase: 'success' });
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
     * away. As the SDK answers it: `timeStart` and `timeout` are the
     * accounts' BNs, whatever their types say.
     */
    const running = (inMs: number, fields: Record<string, unknown> = {}) => ({
      project: new PublicKey(PROJECT),
      node: new PublicKey(NODE),
      ipfsJob: 'QmDefinition',
      state: 'RUNNING',
      timeStart: new BN(Math.floor((Date.now() + inMs) / 1000) - 3600),
      timeout: new BN(3600),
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
      const { done } = await start();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalled());

      // The deadline, and the margin left the node.
      await vi.advanceTimersByTimeAsync(60_000 + 119_000);
      expect(logged('missed the expiry')).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;

      expect(h.getJob).toHaveBeenCalledTimes(2);
      expect(logged(`The node missed the expiry of job ${job}`)).toBe(true);
      expect(last()).toMatchObject({ phase: 'success', result: { ipfsHash: 'QmResult' } });
    });

    it('follows a timeout extension instead of stopping the job', async () => {
      h.getJob.mockResolvedValueOnce(running(60_000));
      const extended = running(60_000, { timeout: new BN(7200) });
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
      h.getJob.mockResolvedValue(running(0, { state: 'STOPPED' }));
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
      h.getJob.mockResolvedValue(running(0, { timeStart: new BN(0) }));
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
});
