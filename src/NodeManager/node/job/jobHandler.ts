import EventEmitter from 'events';
import {
  address,
  JobsClient,
  solBytesArrayToIpfsHash,
  type FlowState,
  type Job,
  type NosanaClient,
  type Run,
} from '@nosana/kit';
import { parseBase64RpcAccount, type EncodedAccount } from '@solana/kit';
import { IpfsClientSingleton } from '../../../ipfs/IpfsClient.js';
import { applyLoggingProxyToClass } from '@nosana/common';
import {
  outcomeOnlyResult,
  StopReason,
  StopReasons,
} from '@nosana/job-runtime/host';
import type { NodeRepository } from '../../repository/NodeRepository.js';
import { isRunClosedError, JobRegistry } from './JobRegistry.js';
import { JobRuntimeSession } from './JobRuntimeSession.js';
import type { JobRuntimeEnvironment } from './JobRuntimeEnvironment.js';
import type { ResourceManager } from '../resource/resourceManager.js';
import { reportError } from '../../monitoring/reportError.js';
import { watch } from '../utils/subscription.js';

/**
 * How long a stopped job's sidecar has to wind it down, write its result and
 * exit before the node finishes the job on what the sidecar last wrote.
 */
const STOP_GRACE_MS = 5 * 60 * 1000;

/** An IPFS hash onchain, or null where none is set yet (all zeros). */
function ipfsHashOrNull(bytes: ArrayLike<number>): string | null {
  const array = Array.from(bytes);
  return array.every((byte) => byte === 0) ? null : solBytesArrayToIpfsHash(array);
}

/** A job account, as the kit's jobs.get answers it. */
function toJob(account: EncodedAccount): Job {
  const { address, data } = JobsClient.decodeJobAccount(account);
  const { discriminator: _, ...job } = data;
  return {
    ...job,
    address,
    ipfsJob: ipfsHashOrNull(job.ipfsJob),
    ipfsResult: ipfsHashOrNull(job.ipfsResult),
    price: Number(job.price),
    timeEnd: Number(job.timeEnd),
    timeStart: Number(job.timeStart),
    timeout: Number(job.timeout),
  };
}

/**
 * The node's side of a job: claiming it, watching it onchain, and finishing
 * it with its result. The job itself runs in its runtime sidecar, which the
 * node starts with the job's address alone and waits for to exit (see
 * JobRuntimeSession); the node never sees the job's definition or its
 * result, only the hash it submits.
 */
export class JobHandler {
  private id: string | undefined;
  private job: Job | undefined;
  private accountSubscription: AbortController | undefined;
  private accountPollInterval: NodeJS.Timeout | undefined;

  private runtime: JobRuntimeSession | undefined;
  /** Why the job's runtime could not be started, if it could not. */
  private startFailure: unknown;

  private eventEmitter: EventEmitter;

  private finishing: boolean = false;

  public accountEmitter: EventEmitter;

  constructor(
    private kit: NosanaClient,
    private environment: JobRuntimeEnvironment,
    private resourceManager: ResourceManager,
    /** Keeps the last job submitted, whose run the node must not take again. */
    private repository: Pick<NodeRepository, 'setFinishedJob'>,
    /** Holds each running job's directory. */
    private dataDir: string,
  ) {
    applyLoggingProxyToClass(this);

    this.eventEmitter = new EventEmitter();
    this.accountEmitter = new EventEmitter();
  }

  /**
   * Expose a method to allow external consumers to listen for events
   */
  on(event: string, listener: (...args: any[]) => void): void {
    this.eventEmitter.on(event, listener);
  }

  /**
   * Expose a method to remove listeners
   */
  off(event: string, listener: (...args: any[]) => void): void {
    this.eventEmitter.off(event, listener);
  }

  public get(): Job | undefined {
    return this.job;
  }

  private jobId(): string {
    if (!this.id) {
      throw new Error('Job ID is not set');
    }
    return this.id;
  }

  public clearJob() {
    this.job = undefined;
    this.finishing = false;
    this.startFailure = undefined;
  }

  private formatErrorDetails(error: unknown): string {
    if (!(error instanceof Error)) {
      return String(error);
    }

    const details = [error.message];
    const cause = (error as Error & { cause?: unknown }).cause;

    if (cause instanceof Error) {
      let causeDetails = cause.message;
      const causeCode = (cause as Error & { code?: string }).code;
      if (causeCode) {
        causeDetails += ` [${causeCode}]`;
      }
      details.push(`cause: ${causeDetails}`);
    } else if (cause !== undefined) {
      details.push(`cause: ${String(cause)}`);
    }

    return details.join(' | ');
  }

  async claim(jobAddress: string): Promise<Job> {
    try {
      const job: Job = await this.kit.jobs.get(address(jobAddress));
      this.id = jobAddress;
      this.job = job;
      return job;
    } catch (error) {
      throw new Error(`could not start job: ${this.formatErrorDetails(error)}`);
    }
  }

  /** `run` is for the log alone: the job's onchain start (see NodeLog). */
  register(jobAddress: string, run: Run, job: Job) {
    JobRegistry.getInstance().register(jobAddress, job);
  }

  deregister(jobAddress: string) {
    JobRegistry.getInstance().remove(jobAddress);
  }

  async nodeStop(): Promise<void> {
    await this.stopJob(StopReasons.QUIT);

    const registry = JobRegistry.getInstance();
    const registered = this.id !== undefined && registry.has(this.id);
    await registry.stop(this.kit, () => this.resultHash());
    // Gone from the registry once its result is in (or it was already over);
    // still there, it is owed a submit, and its runtime is kept for it.
    const owed = registered && registry.has(this.id!);
    if (registered && !owed) this.repository.setFinishedJob(this.id!);

    if (owed) await this.releaseRuntime();
    else await this.removeRuntime();

    this.stopListeningForAccountChanges();
    // every cycle registers its own listeners, the previous job's must not
    // answer for the next one
    this.accountEmitter.removeAllListeners();
    this.clearJob();
  }

  private listenForAccountChanges() {
    const jobAddress = address(this.jobId());
    const subscription = new AbortController();
    this.accountSubscription = subscription;

    void watch(
      (abortSignal) =>
        this.kit.solana.rpcSubscriptions
          .accountNotifications(jobAddress, { encoding: 'base64', commitment: 'confirmed' })
          .subscribe({ abortSignal }),
      ({ value }) => {
        const job = toJob(parseBase64RpcAccount(jobAddress, value));

        if (job.state >= 2) {
          this.finishing = true;
          this.accountEmitter.emit('stopped', job);
          return;
        }

        this.accountEmitter.emit('changed', job);
      },
      subscription.signal,
    );
  }

  /**
   * The subscription alone is not enough: a websocket can drop a
   * notification. Reading the chain on an interval keeps the node from
   * working a job that has already ended onchain.
   */
  private pollForAccountChanges() {
    const jobAddress = address(this.jobId());

    const interval = setInterval(async () => {
      try {
        // the job as it is onchain: a queued job is not looked up as running
        const jobAccount = await this.kit.jobs.get(jobAddress, false);

        // stopped or replaced by the next job while the request was out
        if (this.accountPollInterval !== interval) return;

        if (jobAccount.state >= 2) {
          this.stopPollingForAccountChanges();
          this.finishing = true;
          this.accountEmitter.emit('stopped', jobAccount);
          return;
        }

        this.accountEmitter.emit('changed', jobAccount);
      } catch {
        // an RPC failure says nothing about the job, the next poll retries
      }
    }, 60000);

    this.accountPollInterval = interval;
  }

  private stopPollingForAccountChanges() {
    if (this.accountPollInterval) {
      clearInterval(this.accountPollInterval);
      this.accountPollInterval = undefined;
    }
  }

  private stopListeningForAccountChanges() {
    this.stopPollingForAccountChanges();
    this.accountSubscription?.abort();
    this.accountSubscription = undefined;
  }

  /**
   * Starts the job's runtime, or takes over the one the job already has: a
   * node that restarted (an update, a crash) mid-job finds the job's sidecar
   * where it left it, still running or exited with its result. One running
   * on an older job runtime image than this node's is replaced first (see
   * JobRuntimeSession.attach). False when it could not start; the job is then
   * finished as failed.
   */
  async start(job: Job): Promise<boolean> {
    const jobId = this.jobId();
    const runtime = this.session(job);

    try {
      if (await this.environment.has(jobId)) {
        await runtime.attach({ renew: true });
        console.log(`Reattached to the runtime of job ${jobId}`);
      } else {
        await runtime.start();
      }
    } catch (error) {
      this.startFailure = error;
      void reportError({
        error_type: 'jobRuntimeStart',
        error_name: error instanceof Error ? error.name : 'Error',
        error_message: this.formatErrorDetails(error),
        error_stack: error instanceof Error ? (error.stack ?? '') : '',
      });
      return false;
    }

    this.runtime = runtime;

    this.listenForAccountChanges();
    this.pollForAccountChanges();

    return true;
  }

  /**
   * Takes over the runtime of a job that ran out while the node was down, so
   * it can be stopped and its result submitted; false when it has none.
   */
  async attachExpired(job: Job): Promise<boolean> {
    if (!(await this.environment.has(this.jobId()))) return false;

    const runtime = this.session(job);

    await runtime.attach();
    this.runtime = runtime;
    return true;
  }

  private session(job: Job): JobRuntimeSession {
    return new JobRuntimeSession({
      sdk: this.kit,
      environment: this.environment,
      resourceManager: this.resourceManager,
      dataDir: this.dataDir,
      jobAddress: this.jobId(),
      project: job.project,
    });
  }

  /**
   * Where the job's runtime serves its job API, while this node runs it;
   * undefined for any other job.
   */
  async jobRuntimeUrl(jobId: string): Promise<string | undefined> {
    if (!this.runtime || this.id !== jobId) return undefined;
    return this.environment.url(jobId);
  }

  /** Waits out the job, until its runtime exits with its result. */
  async runWithErrorHandling(): Promise<void> {
    await this.runtime?.done;

    if (this.finishing) {
      // We’ve already emitted 'stopped' (or are otherwise finishing).
      return;
    }

    this.accountEmitter.emit('completed');
  }

  /**
   * Stops the job: its runtime winds it down, writes its result and exits,
   * which this waits for, up to a grace period.
   */
  async stopJob(reason: StopReason): Promise<void> {
    const runtime = this.runtime;
    if (!runtime) return;

    runtime.stop(reason);

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      runtime.done,
      new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_GRACE_MS))),
    ]);
    clearTimeout(timer);
  }

  /**
   * Submits the job's result, and removes its runtime once nothing is owed:
   * the result is in, or the run is already closed onchain. A submit that
   * fails otherwise keeps the runtime, its result in it, for the next start
   * to take over and submit again, rather than run the job again.
   */
  async finish(reason: StopReason): Promise<void> {
    let owed = true;
    try {
      const jobId = this.jobId();
      const job = address(jobId);

      const ipfsResultsHash = await this.resultHash();

      // finish finds the job's run itself, and may come with the instructions
      // that make the token accounts it pays into
      await this.kit.solana.buildSignAndSend(
        reason == StopReasons.STOPPED
          ? await this.kit.jobs.complete({ job, ipfsResultsHash })
          : await this.kit.jobs.finish({ job, ipfsResultsHash }),
      );
      owed = false;
      this.repository.setFinishedJob(jobId);
    } catch (error) {
      if (isRunClosedError(error)) owed = false;
      throw new Error(`Failed to finish job: ${this.formatErrorDetails(error)}`);
    } finally {
      if (owed) await this.releaseRuntime();
      else await this.removeRuntime();
    }
  }

  /**
   * The result to submit: the hash the job's runtime pinned, or, when it
   * pinned none (it never started, or failed to publish), the outcome alone,
   * pinned here.
   */
  private async resultHash(): Promise<string> {
    const status = this.runtime?.status;
    if (status?.result?.ipfsHash) return status.result.ipfsHash;

    return IpfsClientSingleton.pin(
      status ? outcomeOnlyResult(status) : this.unstartedResult(),
    );
  }

  /** The result of a job that never got a runtime. */
  private unstartedResult(): FlowState {
    const failed = this.startFailure !== undefined;
    return {
      status: failed ? 'failed' : '',
      startTime: 0,
      endTime: null,
      opStates: [],
      errors: failed ? [this.formatErrorDetails(this.startFailure)] : [],
    };
  }

  /**
   * Removes the job's sidecar and whatever is left of the job, and its
   * directory, taking what the job changed in the cache records first.
   */
  private async removeRuntime(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = undefined;
    await runtime?.remove();
  }

  /**
   * Lets go of the job's runtime, leaving it for the next start to take over.
   * The session is kept, released: a submit retried before then (nodeStop)
   * reads the result from it.
   */
  private async releaseRuntime(): Promise<void> {
    await this.runtime?.release();
  }

  /**
   * Removes the directories of jobs nothing will come back for, all but
   * `liveJob`'s (see JobRuntimeSession.removeLeftovers).
   */
  async removeLeftoverJobs(liveJob?: string): Promise<void> {
    await JobRuntimeSession.removeLeftovers(
      this.dataDir,
      this.environment,
      this.resourceManager,
      liveJob,
    );
  }
}
