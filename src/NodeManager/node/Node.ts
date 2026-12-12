import type { Address, Market, NosanaClient } from '@nosana/kit';

import { getKit, nodeAddress } from '../sdk/index.js';
import { MarketHandler } from './market/marketHandler.js';
import { NodeNotRegisteredError } from '../errors/NodeNotRegisteredError.js';
import { RunHandler } from './run/runHandler.js';
import { JobHandler } from './job/jobHandler.js';
import type { JobRuntimeEnvironment } from './job/JobRuntimeEnvironment.js';
import { ContainerJobRuntime } from './job/ContainerJobRuntime.js';
import { selectJobRuntimeEnvironment } from './job/selectJobRuntimeEnvironment.js';
import { DB } from '../db/index.js';
import { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import { Provider } from '../provider/Provider.js';
import { applyLoggingProxyToClass } from '@nosana/common';
import { ApiHandler } from './api/ApiHandler.js';
import { NodeRepository } from '../repository/NodeRepository.js';
import { HealthHandler } from './health/healthHandler.js';
import { KeyHandler } from './key/keyHandler.js';
import { ExpiryHandler } from './expiry/expiryHandler.js';
import { ResourceManager } from './resource/resourceManager.js';
import { selectContainerOrchestrationProvider } from '@nosana/container-orchestrator';
import { nodeOrchestrationHooks } from '../provider/orchestrationHooks.js';
import { RegisterHandler } from './register/index.js';
import { BalanceHandler } from './balance/balanceHandler.js';
import {
  abortControllerSelector,
  nodeAbortControllerSelector,
} from './abort/abortControllerSelector.js';
import { pollForRun } from './utils/poll.js';
import { configs } from '../configs/configs.js';
import { reportError } from '../monitoring/reportError.js';
import { updateWatcher } from '../../version/updateWatcher.js';
import { StopReason, StopReasons } from '@nosana/job-runtime/host';

/**
 * The operator's stop after the running job: `s` asks, `y` confirms and any
 * other key declines. Confirmed, the job's extensions are rejected onchain, so
 * the client can't keep it running and the stop can't be undone.
 */
export type StopAfterJob = 'off' | 'confirming' | 'rejecting' | 'armed' | 'failed';

const REJECT_ATTEMPTS = 3;
const REJECT_RETRY_MS = 5_000;

/** How often, and how far apart, the run is read before startup gives up. */
const LIVE_JOB_READ_ATTEMPTS = 3;
const LIVE_JOB_RETRY_MS = 5_000;

export class BasicNode {
  private apiHandler: ApiHandler;
  private balanceHandler: BalanceHandler;
  private runHandler: RunHandler;
  private marketHandler: MarketHandler;
  private jobHandler: JobHandler;
  private keyHandler: KeyHandler;
  private healthHandler: HealthHandler;
  private expiryHandler: ExpiryHandler;
  private registerHandler: RegisterHandler;
  private repository: NodeRepository;
  private resourceManager: ResourceManager;
  private provider: Provider;
  /** Where each job's runtime runs. */
  private environment: JobRuntimeEnvironment;
  private containerOrchestration: ContainerOrchestrationInterface;
  private exiting = false;
  private stopAfterJob: StopAfterJob = 'off';
  private rejection: Promise<StopAfterJob> | undefined;
  /** The job this cycle claimed, whose extensions a stop rejects. */
  private claimedJob: Address | undefined;
  /** Set by `run()` while a real job executes; the benchmark never sets it. */
  private jobRunning = false;

  /** The node's client on @nosana/kit. */
  private kit: NosanaClient;
  constructor(options: { [key: string]: any }) {
    this.kit = getKit();

    const store = new DB(options.config);
    const db = store.db;
    this.repository = new NodeRepository(db);
    this.containerOrchestration = selectContainerOrchestrationProvider(
      options.provider,
      options.podman,
      options.gpu,
      options.trustedExecutionRuntime,
      nodeOrchestrationHooks(this.repository),
    );
    this.resourceManager = new ResourceManager(
      this.containerOrchestration,
      this.repository,
      { reclaimSocketDir: store.dir },
    );

    this.provider = new Provider(
      this.containerOrchestration,
      this.resourceManager,
      !options.vm && !options.cvm,
    );

    this.environment = selectJobRuntimeEnvironment(options, {
      containerOrchestration: this.containerOrchestration,
      repository: this.repository,
      resourceManager: this.resourceManager,
      dataDir: store.dir,
    });

    this.apiHandler = new ApiHandler(
      nodeAddress(),
      this.repository,
      this.provider,
      options.port,
      // Read when a request comes in: the job handler is made below.
      (jobId) => this.jobHandler.jobRuntimeUrl(jobId),
    );
    this.balanceHandler = new BalanceHandler(this.kit);

    this.jobHandler = new JobHandler(this.kit, this.environment, this.repository, store.dir);
    this.marketHandler = new MarketHandler(this.kit, this.environment, store.dir);
    this.runHandler = new RunHandler(this.kit, this.repository);

    this.keyHandler = new KeyHandler(this.kit);

    this.healthHandler = new HealthHandler(
      this.kit,
      this.containerOrchestration,
      this.marketHandler,
      this.keyHandler,
    );

    this.registerHandler = new RegisterHandler();

    this.expiryHandler = new ExpiryHandler();

    applyLoggingProxyToClass(this);
  }

  async register() {
    await this.registerHandler.register();
  }

  async healthcheck(): Promise<boolean> {
    /**
     * run health check,
     */
    return await this.healthHandler.run();
  }

  async requestMarket(market?: string): Promise<Market> {
    try {
      return await this.marketHandler.request(market);
    } catch (error) {
      if (error instanceof NodeNotRegisteredError) {
        await this.registerHandler.register();
        return await this.marketHandler.request(market);
      }
      throw error;
    }
  }

  public api(): ApiHandler {
    return this.apiHandler;
  }

  public async isApiActive(): Promise<boolean> {
    const server = `https://${this.node()}.${configs().frp.serverAddr}`;
    return await this.apiHandler.testApiServerOnce(server);
  }

  public node(): string {
    return nodeAddress();
  }

  async stop(): Promise<void> {
    this.resourceManager.stopPeriodicSweep();
    await this.marketHandler.stop();
    await this.runHandler.stop();

    await this.jobHandler.nodeStop();

    this.expiryHandler.stop();
    nodeAbortControllerSelector().refresh();
  }

  async clean(): Promise<void> {
    /**
     * we want to use stop because it functions like we want
     */
    this.resourceManager.stopPeriodicSweep();
    await this.jobHandler.nodeStop();

    await this.marketHandler.clean();
    await this.runHandler.clean();

    // await this.jobHandler.stop();
    this.expiryHandler.stop();
    nodeAbortControllerSelector().refresh();
  }

  async start(): Promise<void> {
    if (
      (await this.balanceHandler.balance()) &&
      !this.balanceHandler.sufficient()
    ) {
      await this.balanceHandler.waitForSol();
    }

    /**
     * get an instance to the container
     */
    await this.containerOrchestration.getConnection();

    /**
     * check if the container is fine and healthy
     */
    const { status, error } = await this.containerOrchestration.healthy();
    if (!status) {
      throw new Error(
        `error on container orchestration (docker or podman), error: ${error}`,
      );
    }
  }

  /**
   * The job of a run this node still holds: a job whose runtime may have
   * outlived the node's last process. Undefined when there is none. A run
   * that can't be read is tried again a few times and then throws, as
   * pending() would: taken for no run, it would let the node request a
   * market, and a benchmark run next to the job.
   */
  async liveJob(): Promise<string | undefined> {
    for (let attempt = 1; ; attempt++) {
      try {
        const run = await this.runHandler.checkRun();
        return run?.job;
      } catch (error) {
        if (attempt >= LIVE_JOB_READ_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, LIVE_JOB_RETRY_MS));
      }
    }
  }

  /**
   * Brings the resource records in line with the host and removes what
   * earlier jobs left. A live job's containers are spared, to take over, and
   * its sidecar has the cache to itself until it is over.
   */
  async setup(liveJob?: string): Promise<void> {
    await this.resourceManager.resyncResourcesDB(liveJob);
    await this.environment.sweep(liveJob).catch((error) =>
      console.error(`Failed to remove what earlier jobs left: ${(error as Error).message}`),
    );
    await this.jobHandler.removeLeftoverJobs(liveJob);
  }

  async fetchMarketResources(market: Market): Promise<void> {
    // For a job runtime that runs its jobs elsewhere: it fetches them there instead.
    if (
      process.env.MARKET_RESOURCES_IN_JOB_RUNTIME === 'true' &&
      this.environment instanceof ContainerJobRuntime
    ) {
      return this.environment.fetchMarketResources(market.address.toString());
    }
    await this.resourceManager.fetchMarketRequiredResources(market);
  }

  /**
   * Best effort: a registry that is down for a moment should not stop the
   * node, and each sidecar start (a benchmark's, a job's) pulls the image
   * again if it is missing, failing that run if it still cannot. So a failure
   * is shown to the operator and reported off the node, and the node goes on.
   */
  async pullJobRuntimeImage(): Promise<void> {
    try {
      await this.environment.prepare();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      console.error(
        `Failed to pull the job runtime image, each job will try again: ${failure.message}`,
      );
      void reportError({
        error_type: 'jobRuntimeImagePull',
        error_name: failure.name,
        error_message: failure.message,
        error_stack: failure.stack ?? '',
      });
    }
  }

  run(): Promise<void> {
    return new Promise<void>(async (resolve, reject) => {
      try {
        let resolvedStatus: StopReason = StopReasons.COMPLETED;

        const periodicHealthcheck = async (): Promise<boolean> => {
          const { status } = await this.containerOrchestration.healthy();
          if (!status) {
            return false;
          }
          return true;
        };

        /**
         * The two waits of a cycle, this one and the job's below, are where
         * the node may leave for an update: queued, its position is onchain,
         * and running a job, the job's sidecar runs it on and the next node
         * takes it over. The claim and the finish in between are not.
         */
        this.resourceManager.startPeriodicSweep(() => !this.jobRunning);
        let run;
        try {
          run = await updateWatcher.leaveDuring(
            this.runHandler.startRunMonitoring(periodicHealthcheck),
          );
        } finally {
          this.resourceManager.stopPeriodicSweep();
        }

        /**
         * Once we have found a run in the queue, we want to stop this run monitoring
         */
        this.runHandler.stopRunMonitoring();

        /**
         * Once we have found a run in the run, we want to stop this market queue monitoring,
         * because this can come earlier than the market queue.
         */
        this.marketHandler.stopMarketQueueMonitoring();

        const jobAddress = run.job;

        /**
         * Claim the job by polling the job and setting it in the job handler
         * as the current job for this cycle.
         */
        const job = await this.jobHandler.claim(jobAddress);

        /**
         * register the job in the job registry
         */
        this.jobHandler.register(jobAddress, run, job);

        /**
         * A stop confirmed before a restart is kept onchain: the job's
         * extensions are rejected, so the node still stops after it.
         */
        this.claimedJob = jobAddress;
        this.stopAfterJob = job.extensionRejected ? 'armed' : 'off';

        /**
         * Check if the job is expired. If it is, quit the job;
         * otherwise, continue to start.
         */
        if (!this.expiryHandler.expired(run, job)) {
          const stopReason = new Promise<
            (typeof StopReasons)[keyof typeof StopReasons]
          >((resolveStop) => {
            /**
             * start monitoring for the stop signal from the smart contract
             */
            this.jobHandler.accountEmitter.once('stopped', async () => {
              await this.jobHandler.stopJob(StopReasons.STOPPED);

              abortControllerSelector().abort('stopped');
              resolveStop(StopReasons.STOPPED);
            });

            /**
             * start the signal from the job completed
             */
            this.jobHandler.accountEmitter.once('completed', async () => {
              resolveStop(StopReasons.COMPLETED);
            });

            /**
             * This starts the expiry settings to monitor expiry time
             */
            this.expiryHandler.init<void>(
              run,
              job,
              this.jobHandler.accountEmitter,
              async () => {
                /**
                 * the job's runtime stops its operations and reports its result
                 */
                await this.jobHandler.stopJob(StopReasons.EXPIRED);

                abortControllerSelector().abort('expired');
                resolveStop(StopReasons.EXPIRED);
              },
            );
          });

          /**
           * Start the job. This includes downloading the job definition, starting the flow,
           * checking if the flow exists, and quitting the job if it fails to start.
           */
          const shouldStart = await this.jobHandler.start(job);

          if (shouldStart) {
            this.jobRunning = true;

            /**
             * Run the flow asynchronously and handle errors via a Promise.
             * This lets us run the job in the background (async) and still get an error in this main process.
             */
            await updateWatcher.leaveDuring(
              this.jobHandler.runWithErrorHandling(),
            );

            /**
             * Wait for the job to expire before continuing if the setup was successful.
             */
            // await this.expiryHandler.waitUntilExpired();

            resolvedStatus = await stopReason;
            this.jobRunning = false;
          }
        } else if (await this.jobHandler.attachExpired(job)) {
          /**
           * The job ran out while the node was down, and its runtime is still
           * running it: stopped, it reports the result to submit.
           */
          await this.jobHandler.stopJob(StopReasons.EXPIRED);
          resolvedStatus = StopReasons.EXPIRED;
        }

        if (!this.exiting) {
          /**
           * Upload the result and end the flow; also clean up flow.
           */
          await this.jobHandler.finish(resolvedStatus);

          this.jobHandler.deregister(jobAddress);

          // Resolve the Promise normally
          resolve();
        }
      } catch (error) {
        this.jobRunning = false;
        // Reject the Promise if any errors occur
        reject(error);
      }
    });
  }

  async pending(): Promise<boolean> {
    return !!(await this.runHandler.checkRun());
  }

  async queue(market?: string): Promise<void> {
    /**
     *
     * check if market was specified and if it wasnt select market from list
     */
    if (!market) {
      throw new Error(
        'market is not specified, TODO: market will be recommended',
      );
    }

    /**
     * check if the node is already queued in a market and if not
     * this node will join the market, or skip if it is already joined
     */
    let joinedMarket = await this.marketHandler.checkQueuedInMarket();

    /**
     * set the market that will be all through the marketHandler for
     * the rest of this cycle until this job is finished
     */
    await this.marketHandler.setMarket(market);

    if (!joinedMarket) {
      joinedMarket = await this.marketHandler.join(
        this.keyHandler.getAccessKey(),
      );
    } else {
      this.marketHandler.setInMarket();
    }
  }

  /**
   * Settles when the node should start over: it is no longer queued in the
   * market and no run came for it in time. Never settles otherwise; the job
   * loop races it against run().
   */
  public async monitorMarket(): Promise<void> {
    const timeout = 30000;
    let firstMarketCheck = true;

    return new Promise<void>((resolve) => {
      this.marketHandler.startMarketQueueMonitoring(
        (market: Market | undefined) => {
          try {
            if (!market) {
              this.marketHandler.stopMarketQueueMonitoring();

              const { promise: runPolling, cancel } = pollForRun(() =>
                this.runHandler.getRun(),
              );

              Promise.race([
                runPolling,
                new Promise((_, rejectTimeout) =>
                  setTimeout(
                    () => rejectTimeout(new Error('TimedOutWaitingForRuns')),
                    timeout,
                  ),
                ),
              ])
                .then(() => {
                  cancel();
                  // job found no need to do anything
                })
                .catch((err) => {
                  cancel();
                  if (
                    err.message === 'TimedOutWaitingForRuns' &&
                    !this.runHandler.getRun()
                  ) {
                    console.warn('Market timeout: the node left the market, starting over');
                    resolve();
                  }
                });
            } else {
              this.marketHandler.processMarketQueuePosition(
                market,
                firstMarketCheck,
              );
              firstMarketCheck = false;
            }
          } catch (error) { }
        },
      );
    });
  }

  public exit() {
    this.exiting = true;
  }

  /** The operator's key while a job runs: see StopAfterJob. Once confirmed, no key changes it. */
  public stopAfterJobKey(key: string): StopAfterJob {
    if (this.stopAfterJob === 'confirming') {
      this.stopAfterJob = key.toLowerCase() === 'y' ? 'rejecting' : 'off';
    } else if (key === 's' && (this.stopAfterJob === 'off' || this.stopAfterJob === 'failed')) {
      this.stopAfterJob = 'confirming';
    }
    return this.stopAfterJob;
  }

  /** Sends the confirmed rejection, once however often it is called: `armed` once it holds. */
  public rejectExtensions(): Promise<StopAfterJob> {
    if (this.stopAfterJob === 'rejecting') this.rejection ??= this.sendRejection();
    return this.rejection ?? Promise.resolve(this.stopAfterJob);
  }

  public async shouldShutdownAfterJob(): Promise<boolean> {
    await this.rejection;
    return this.stopAfterJob === 'armed';
  }

  private async sendRejection(): Promise<StopAfterJob> {
    const job = this.claimedJob!;
    for (let attempt = 1; this.stopAfterJob === 'rejecting'; attempt++) {
      try {
        await this.kit.solana.buildSignAndSend(await this.kit.jobs.rejectExtension({ job }));
        this.stopAfterJob = 'armed';
      } catch {
        // A send can land and still fail to confirm: the job account says.
        if (await this.extensionRejected(job)) this.stopAfterJob = 'armed';
        else if (attempt === REJECT_ATTEMPTS) this.stopAfterJob = 'failed';
        else await new Promise((resolve) => setTimeout(resolve, REJECT_RETRY_MS));
      }
    }
    this.rejection = undefined;
    return this.stopAfterJob;
  }

  private async extensionRejected(job: Address): Promise<boolean> {
    try {
      return (await this.kit.jobs.get(job, false)).extensionRejected;
    } catch {
      return false;
    }
  }

  public isRunningJob(): boolean {
    return this.jobRunning;
  }

  public async conclude() {
    if (this.runHandler.getRun()) {
      await this.jobHandler.finish(StopReasons.QUIT);
    }
  }

  public restartDelay(time: number): Promise<void> {
    return new Promise((resolve) => {
      let timer = time;

      const intervalId = setInterval(() => {
        timer--;

        if (timer <= 0) {
          clearInterval(intervalId);
          resolve();
        }
      }, 1000); // 1000 ms = 1 second
    });
  }
}
