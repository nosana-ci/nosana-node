import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { solBytesArrayToIpfsHash } from '@nosana/kit';
import {
  HostClient,
  deriveJobRuntimeStatus,
  readJson,
  type JobRuntimeSeed,
  type JobRuntimeStatus,
  StopReasons,
} from '@nosana/job-runtime/host';

import { JobHandler } from '../jobHandler.js';
import { JobRegistry } from '../JobRegistry.js';
import { IpfsClientSingleton } from '../../../../ipfs/IpfsClient.js';
import { fakeSubscription, randomAddress } from '../../__tests__/kitFakes.js';

vi.mock('../../../monitoring/reportError.js', () => ({
  reportError: vi.fn(),
}));

const JOB = randomAddress();
const PROJECT = randomAddress();
const MARKET = randomAddress();
/** The hash a sidecar pinned, and the one the node pins for an outcome. */
const RUNTIME_HASH = solBytesArrayToIpfsHash(Array(32).fill(1));
const NODE_HASH = solBytesArrayToIpfsHash(Array(32).fill(2));

const SNAPSHOT = { images: {}, volumes: {}, marketImages: ['market:1'], marketVolumes: [] };

const job = {
  address: JOB,
  project: PROJECT,
  market: MARKET,
  ipfsJob: 'unused-by-the-node',
} as any;
const run = { address: randomAddress(), job: JOB, time: 1_700_000_000 } as any;

/** What the kit's finish and complete build, for buildSignAndSend to send. */
const FINISH = [{ finish: JOB }];
const COMPLETE = { complete: JOB };

/** A finished job's status, as its sidecar writes it last. */
function finished(result: JobRuntimeStatus['result']): JobRuntimeStatus {
  return {
    ...deriveJobRuntimeStatus({
      status: 'success',
      startTime: 1,
      endTime: 2,
      opStates: [],
    }),
    result,
  };
}

/**
 * A job from the node's side: it starts the job's runtime with the job's
 * address, waits for it to exit and finishes the job from what it left in
 * the job's directory. The sidecar's part is played here: a HostClient on
 * the job's socket, files in the directory, and the exits the runtime
 * environment answers.
 */
describe('JobHandler with a job runtime', () => {
  let dataDir: string;
  let kit: any;
  let environment: any;
  let resourceManager: any;
  let repository: { setFinishedJob: ReturnType<typeof vi.fn> };
  let handler: JobHandler;
  let sidecar: HostClient;
  /** Makes the sidecar the node is waiting on exit. */
  let exitRuntime: (exit: { exitCode: number } | undefined) => void;

  const jobDir = () => path.join(dataDir, 'jobs', JOB);
  const socketPath = () => path.join(jobDir(), 'host.sock');

  /** The sidecar sends its last status (if any) over the socket and exits. */
  const exitWith = async (result?: JobRuntimeStatus['result'], exitCode = 0) => {
    if (result) await sidecar.reportStatus(finished(result));
    exitRuntime({ exitCode });
  };

  /** A sidecar left from before the node restarted: its directory, as it left it. */
  /** The job was finished onchain with this hash, its instructions sent. */
  const expectFinished = (ipfsResultsHash: string) => {
    expect(kit.jobs.finish).toHaveBeenLastCalledWith({ job: JOB, ipfsResultsHash });
    expect(kit.solana.buildSignAndSend).toHaveBeenLastCalledWith(FINISH);
  };

  const leftBehind = () => {
    fs.mkdirSync(jobDir(), { recursive: true });
    environment.has.mockResolvedValue(true);
  };

  beforeEach(async () => {
    // Not os.tmpdir(): on macOS it alone leaves too little of a unix socket
    // path's 104 bytes for jobs/<job address>/host.sock.
    dataDir = fs.mkdtempSync('/tmp/jl-');
    kit = {
      jobs: {
        get: vi.fn(async () => job),
        finish: vi.fn(async () => FINISH),
        complete: vi.fn(async () => COMPLETE),
      },
      solana: {
        buildSignAndSend: vi.fn(async () => 'signature'),
        rpcSubscriptions: {
          accountNotifications: vi.fn(() => ({ subscribe: fakeSubscription().subscribe })),
        },
      },
      authorization: {
        generateHeaders: vi.fn(
          async (message: string) => new Headers({ Authorization: `signed:${message}` }),
        ),
      },
    };
    environment = {
      keepsCache: true,
      restartsRuntime: true,
      has: vi.fn(async () => false),
      isOutdated: vi.fn(async () => false),
      start: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      wait: vi.fn(
        () => new Promise((resolve) => (exitRuntime = resolve)),
      ),
      restart: vi.fn(async () => undefined),
    };
    resourceManager = {
      jobCacheSnapshot: vi.fn(() => SNAPSHOT),
      applyJobCacheChanges: vi.fn(),
    };
    vi.spyOn(IpfsClientSingleton, 'pin').mockResolvedValue(NODE_HASH);

    repository = { setFinishedJob: vi.fn() };
    handler = new JobHandler(kit, environment, resourceManager, repository, dataDir);
    await handler.claim(JOB);
    sidecar = new HostClient(socketPath(), { retryDelayMs: 10, retryAttempts: 50 });
  });

  afterEach(async () => {
    await (handler as any).removeRuntime();
    (handler as any).stopListeningForAccountChanges();
    JobRegistry.getInstance().remove(JOB);
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('starts the runtime with the job address and its seed, and serves it the socket', async () => {
    expect(await handler.start(job)).toBe(true);

    // An onchain job's sidecar keeps the text console.
    expect(environment.start).toHaveBeenCalledWith(JOB, jobDir(), 'onchain', undefined);
    expect(readJson<JobRuntimeSeed>(path.join(jobDir(), 'seed.json'))).toEqual({
      version: 1,
      resources: SNAPSHOT,
    });
    // The sidecar writes here as root without capabilities.
    expect(fs.statSync(jobDir()).mode & 0o777).toBe(0o777);
    expect(await sidecar.signAuth()).toBe(`signed:${JOB}`);
  });

  it('submits the hash the runtime left, takes back its cache changes, then removes it', async () => {
    await handler.start(job);
    const completed = vi.fn();
    handler.accountEmitter.on('completed', completed);
    const changes = { version: 1, images: { 'img:1': { usage: 1 } }, volumes: {} };
    fs.writeFileSync(path.join(jobDir(), 'resources.json'), JSON.stringify(changes));

    const running = handler.runWithErrorHandling();
    await exitWith({ ipfsHash: RUNTIME_HASH });
    await running;
    expect(completed).toHaveBeenCalledOnce();

    await handler.finish(StopReasons.COMPLETED);

    expectFinished(RUNTIME_HASH);
    expect(IpfsClientSingleton.pin).not.toHaveBeenCalled();
    // Its run, should an RPC still answer it, is not taken again.
    expect(repository.setFinishedJob).toHaveBeenCalledWith(JOB);
    expect(resourceManager.applyJobCacheChanges).toHaveBeenCalledWith(changes);
    expect(environment.remove).toHaveBeenCalledWith(JOB);
    expect(fs.existsSync(jobDir())).toBe(false);
  });

  it('leaves out cache changes of a version it does not know', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await handler.start(job);
    const changes = { version: 2, images: { 'img:1': { usage: 1 } }, volumes: {} };
    fs.writeFileSync(path.join(jobDir(), 'resources.json'), JSON.stringify(changes));

    const running = handler.runWithErrorHandling();
    await exitWith({ ipfsHash: RUNTIME_HASH });
    await running;
    await handler.finish(StopReasons.COMPLETED);

    expect(resourceManager.applyJobCacheChanges).not.toHaveBeenCalled();
    expect(environment.remove).toHaveBeenCalledWith(JOB);
    expect(fs.existsSync(jobDir())).toBe(false);
  });

  it('takes back no cache changes from an environment that keeps none', async () => {
    environment.keepsCache = false;
    const changes = { version: 1, images: { 'img:1': { usage: 1 } }, volumes: {} };
    const left = path.join(dataDir, 'jobs', 'old-job');
    fs.mkdirSync(left, { recursive: true });
    fs.writeFileSync(path.join(left, 'resources.json'), JSON.stringify(changes));
    await handler.removeLeftoverJobs(JOB);
    expect(fs.existsSync(left)).toBe(false);

    await handler.start(job);
    fs.writeFileSync(path.join(jobDir(), 'resources.json'), JSON.stringify(changes));
    const running = handler.runWithErrorHandling();
    await exitWith({ ipfsHash: RUNTIME_HASH });
    await running;
    await handler.finish(StopReasons.COMPLETED);

    expect(resourceManager.applyJobCacheChanges).not.toHaveBeenCalled();
    expect(environment.remove).toHaveBeenCalledWith(JOB);
    expect(fs.existsSync(jobDir())).toBe(false);
  });

  it('pins the outcome itself when the runtime’s status is not one it can read', async () => {
    await handler.start(job);
    const running = handler.runWithErrorHandling();
    // Written by a sidecar of an earlier release; the socket refuses it.
    fs.writeFileSync(
      path.join(jobDir(), 'status.json'),
      JSON.stringify({ ...finished(undefined), result: { ipfsHash: 42 } }),
    );
    exitRuntime({ exitCode: 0 });
    await running;

    expect((handler as any).runtime.status).toBeUndefined();
    await handler.finish(StopReasons.COMPLETED);

    expect(IpfsClientSingleton.pin).toHaveBeenCalledWith(
      expect.objectContaining({ opStates: [], errors: [] }),
    );
    expectFinished(NODE_HASH);
  });

  it('starts a runtime that exited before its result again, and finishes from the next', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await handler.start(job);
    // The exited container is still there.
    environment.has.mockResolvedValue(true);

    const running = handler.runWithErrorHandling();
    await exitWith(undefined, 137);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(environment.restart).toHaveBeenCalledWith(JOB);
    expect(environment.start).toHaveBeenCalledOnce();

    await exitWith({ ipfsHash: RUNTIME_HASH });
    await running;
    await handler.finish(StopReasons.COMPLETED);

    expectFinished(RUNTIME_HASH);
  });

  it('starts a new runtime on the job’s volume when the one it had is gone before its result', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await handler.start(job);
    environment.start.mockClear();

    const running = handler.runWithErrorHandling();
    // Removed from under the node (`docker rm -f`): the wait says gone.
    exitRuntime(undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(environment.restart).not.toHaveBeenCalled();
    expect(environment.start).toHaveBeenCalledWith(JOB, jobDir(), 'onchain', undefined);
    // Its seed is still there for it.
    expect(fs.existsSync(path.join(jobDir(), 'seed.json'))).toBe(true);

    await exitWith({ ipfsHash: RUNTIME_HASH });
    await running;
    await handler.finish(StopReasons.COMPLETED);

    expectFinished(RUNTIME_HASH);
  });

  it('starts a new runtime when the exited one is gone by the time it would start it again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await handler.start(job);
    environment.start.mockClear();

    const running = handler.runWithErrorHandling();
    // The wait saw the exit of a container being removed; it is gone since.
    await exitWith(undefined, 137);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(environment.restart).not.toHaveBeenCalled();
    expect(environment.start).toHaveBeenCalledWith(JOB, jobDir(), 'onchain', undefined);

    await exitWith({ ipfsHash: RUNTIME_HASH });
    await running;
  });

  it('gives up on a runtime that keeps exiting before its result', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await handler.start(job);
    environment.has.mockResolvedValue(true);

    const running = handler.runWithErrorHandling();
    for (let i = 0; i <= 5; i++) {
      await exitWith(undefined, 1);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await running;

    expect(environment.restart).toHaveBeenCalledTimes(5);
  });

  it('seeds a runtime that keeps no cache with none of the node’s records', async () => {
    environment.keepsCache = false;
    await handler.start(job);

    expect(resourceManager.jobCacheSnapshot).not.toHaveBeenCalled();
    expect(readJson<JobRuntimeSeed>(path.join(jobDir(), 'seed.json'))).toEqual({
      version: 1,
      resources: { images: {}, volumes: {}, marketImages: [], marketVolumes: [] },
    });
  });

  it('finishes at once on a runtime its environment does not restart (a VM) that stopped before its result', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    environment.restartsRuntime = false;
    environment.has.mockResolvedValue(true);
    await handler.start(job);
    environment.start.mockClear();

    const running = handler.runWithErrorHandling();
    await exitWith(undefined, 1);
    await running;
    await handler.finish(StopReasons.COMPLETED);

    expect(environment.restart).not.toHaveBeenCalled();
    expect(environment.start).not.toHaveBeenCalled();
    expect(environment.wait).toHaveBeenCalledOnce();
    // No result: the node pins the outcome itself.
    expectFinished(NODE_HASH);
  });

  it('takes over a runtime that outlived the node, and finishes from it', async () => {
    leftBehind();
    // The sidecar has been retrying since the old node went.
    const signed = sidecar.signAuth();

    expect(await handler.start(job)).toBe(true);
    expect(environment.start).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(jobDir(), 'seed.json'))).toBe(false);
    expect(await signed).toBe(`signed:${JOB}`);

    const running = handler.runWithErrorHandling();
    await exitWith({ ipfsHash: RUNTIME_HASH });
    await running;
    await handler.finish(StopReasons.COMPLETED);

    expectFinished(RUNTIME_HASH);
    expect(environment.remove).toHaveBeenCalledWith(JOB);
  });

  it('replaces a taken-over runtime on an older image with one on the node’s, and follows that', async () => {
    leftBehind();
    environment.isOutdated.mockResolvedValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // The old sidecar's requests must find the socket before it is replaced.
    environment.start.mockImplementation(async () => {
      expect(fs.existsSync(socketPath())).toBe(true);
    });

    expect(await handler.start(job)).toBe(true);

    expect(environment.start).toHaveBeenCalledWith(JOB, jobDir(), 'onchain', undefined);
    // The seed is the old one: the new sidecar resumes from the volume.
    expect(fs.existsSync(path.join(jobDir(), 'seed.json'))).toBe(false);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('older job runtime image'));

    const running = handler.runWithErrorHandling();
    await exitWith({ ipfsHash: RUNTIME_HASH });
    await running;
    await handler.finish(StopReasons.COMPLETED);

    expectFinished(RUNTIME_HASH);
  });

  it('keeps following a taken-over runtime it could not replace', async () => {
    leftBehind();
    environment.isOutdated.mockResolvedValue(true);
    environment.start.mockRejectedValue(new Error('no space left on device'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await handler.start(job)).toBe(true);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('no space left'));

    const running = handler.runWithErrorHandling();
    await exitWith({ ipfsHash: RUNTIME_HASH });
    await running;
    await handler.finish(StopReasons.COMPLETED);

    expectFinished(RUNTIME_HASH);
  });

  it('takes over a runtime that finished while the node was down', async () => {
    leftBehind();
    fs.writeFileSync(
      path.join(jobDir(), 'status.json'),
      JSON.stringify(finished({ ipfsHash: RUNTIME_HASH })),
    );
    environment.wait.mockResolvedValue({ exitCode: 0 });

    await handler.start(job);
    await handler.runWithErrorHandling();
    await handler.finish(StopReasons.COMPLETED);

    expectFinished(RUNTIME_HASH);
  });

  it('stops a job that expired while the node was down through its runtime', async () => {
    leftBehind();

    expect(await handler.attachExpired(job)).toBe(true);
    const stopping = handler.stopJob(StopReasons.EXPIRED);
    expect(await sidecar.waitForStop()).toBe('expired');
    await exitWith({ ipfsHash: RUNTIME_HASH });
    await stopping;

    await handler.finish(StopReasons.EXPIRED);

    expect(environment.start).not.toHaveBeenCalled();
    // Stopped as it is, whatever image it is on.
    expect(environment.isOutdated).not.toHaveBeenCalled();
    expectFinished(RUNTIME_HASH);
  });

  it('has nothing to attach to for an expired job without a runtime', async () => {
    expect(await handler.attachExpired(job)).toBe(false);
    expect(fs.existsSync(socketPath())).toBe(false);
  });

  it('stops the job through its runtime, and completes a job stopped onchain', async () => {
    await handler.start(job);

    const stopping = handler.stopJob(StopReasons.STOPPED);
    expect(await sidecar.waitForStop()).toBe('stopped');
    await exitWith({ ipfsHash: RUNTIME_HASH });
    await stopping;

    await handler.finish(StopReasons.STOPPED);

    expect(kit.jobs.complete).toHaveBeenCalledWith({ job: JOB, ipfsResultsHash: RUNTIME_HASH });
    expect(kit.solana.buildSignAndSend).toHaveBeenCalledWith(COMPLETE);
    expect(kit.jobs.finish).not.toHaveBeenCalled();
    expect(repository.setFinishedJob).toHaveBeenCalledWith(JOB);
  });

  it('keeps the runtime of a job whose result could not be submitted', async () => {
    await handler.start(job);
    await exitWith({ ipfsHash: RUNTIME_HASH });
    kit.solana.buildSignAndSend.mockRejectedValue(new Error('blockhash not found'));

    await expect(handler.finish(StopReasons.COMPLETED)).rejects.toThrow('blockhash');

    expect(repository.setFinishedJob).not.toHaveBeenCalled();
    expect(environment.remove).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(jobDir(), 'status.json'))).toBe(true);
    // Its socket goes with this node; the next one serves it again.
    expect(fs.existsSync(socketPath())).toBe(false);
  });

  it('submits a kept job’s result on the next start, without running it again', async () => {
    await handler.start(job);
    await exitWith({ ipfsHash: RUNTIME_HASH });
    kit.solana.buildSignAndSend.mockRejectedValueOnce(new Error('blockhash not found'));
    await expect(handler.finish(StopReasons.COMPLETED)).rejects.toThrow();

    // The next node process: the sidecar is there, exited with its result.
    const next = new JobHandler(kit, environment, resourceManager, repository, dataDir);
    await next.claim(JOB);
    environment.has.mockResolvedValue(true);
    environment.wait.mockResolvedValue({ exitCode: 0 });

    await next.start(job);
    await next.runWithErrorHandling();
    await next.finish(StopReasons.COMPLETED);

    expect(environment.start).toHaveBeenCalledOnce();
    expectFinished(RUNTIME_HASH);
    expect(environment.remove).toHaveBeenCalledWith(JOB);
    (next as any).stopListeningForAccountChanges();
  });

  it('retries a failed submit as the node stops, from the kept result', async () => {
    await handler.start(job);
    handler.register(JOB, run, job);
    await exitWith({ ipfsHash: RUNTIME_HASH });
    kit.solana.buildSignAndSend.mockRejectedValueOnce(new Error('blockhash not found'));
    await expect(handler.finish(StopReasons.COMPLETED)).rejects.toThrow();

    await handler.nodeStop();

    expect(IpfsClientSingleton.pin).not.toHaveBeenCalled();
    expectFinished(RUNTIME_HASH);
    expect(environment.remove).toHaveBeenCalledWith(JOB);
  });

  it('removes the runtime of a job whose run is already closed onchain', async () => {
    await handler.start(job);
    await exitWith({ ipfsHash: RUNTIME_HASH });
    // the kit's finish finds no run for the job
    kit.jobs.finish.mockRejectedValue(
      new Error('Failed to create finish instruction: No job run account found for the specified job'),
    );

    await expect(handler.finish(StopReasons.COMPLETED)).rejects.toThrow();

    expect(environment.remove).toHaveBeenCalledWith(JOB);
    expect(fs.existsSync(jobDir())).toBe(false);
  });

  it('sweeps the directories of jobs nothing comes back for, keeping their cache changes', async () => {
    const left = path.join(dataDir, 'jobs', 'old-job');
    fs.mkdirSync(left, { recursive: true });
    const changes = { version: 1, images: { 'img:1': { usage: 1 } }, volumes: {} };
    fs.writeFileSync(path.join(left, 'resources.json'), JSON.stringify(changes));
    fs.mkdirSync(jobDir(), { recursive: true });

    await handler.removeLeftoverJobs(JOB);

    expect(fs.existsSync(left)).toBe(false);
    expect(fs.existsSync(jobDir())).toBe(true);
    expect(resourceManager.applyJobCacheChanges).toHaveBeenCalledWith(changes);
  });

  it('pins the outcome itself when the runtime published no result', async () => {
    await handler.start(job);
    await exitWith({ error: 'Failed to publish the job result: gateway down' });

    await handler.finish(StopReasons.EXPIRED);

    expect(IpfsClientSingleton.pin).toHaveBeenCalledWith({
      status: 'success',
      startTime: 1,
      endTime: 2,
      opStates: [],
      errors: ['Failed to publish the job result: gateway down'],
    });
    expectFinished(NODE_HASH);
  });

  it('finishes a job whose runtime never started as failed', async () => {
    environment.start.mockRejectedValue(new Error('no space left on device'));

    expect(await handler.start(job)).toBe(false);
    expect(environment.remove).toHaveBeenCalledWith(JOB);
    expect(fs.existsSync(jobDir())).toBe(false);

    await handler.finish(StopReasons.COMPLETED);

    expect(IpfsClientSingleton.pin).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        opStates: [],
        errors: ['no space left on device'],
      }),
    );
    expect(kit.solana.buildSignAndSend).toHaveBeenCalledWith(FINISH);
  });

  it('quits the job when the node stops, submitting the runtime’s result', async () => {
    await handler.start(job);
    handler.register(JOB, run, job);

    const stopped = handler.nodeStop();
    expect(await sidecar.waitForStop()).toBe('quit');
    await exitWith({ ipfsHash: RUNTIME_HASH });
    await stopped;

    expectFinished(RUNTIME_HASH);
    expect(repository.setFinishedJob).toHaveBeenCalledWith(JOB);
    expect(environment.remove).toHaveBeenCalledWith(JOB);
  });
});
