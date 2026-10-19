import { Client, Market } from '@nosana/sdk';

import { getSDK } from '../sdk/index.js';
import { MarketHandler } from './market/marketHandler.js';
import { NodeNotRegisteredError } from '../errors/NodeNotRegisteredError.js';
import { RunHandler } from './run/runHandler.js';
import { JobHandler } from './job/jobHandler.js';
import { DB } from '../db/index.js';
import { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import { Provider } from '../provider/Provider.js';
import { applyLoggingProxyToClass } from '@nosana/common';
import { isNodeOnboarded } from '../utils/utils.js';
import { ApiHandler } from './api/ApiHandler.js';
import { NodeRepository } from '../repository/NodeRepository.js';
import { HealthHandler } from './health/healthHandler.js';
import { KeyHandler } from './key/keyHandler.js';
import { ExpiryHandler } from './expiry/expiryHandler.js';
import { GridHandler } from './grid/gridHandler.js';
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
import { configureJobRuntimeForNode } from './jobRuntime.js';
import {
  StopReason,
  StopReasons,
  TaskManagerRegistry,
} from '@nosana/job-runtime/taskManager';

export class BasicNode {
  private apiHandler: ApiHandler;
  private balanceHandler: BalanceHandler;
  private runHandler: RunHandler;
  private marketHandler: MarketHandler;
  private jobHandler: JobHandler;
  private keyHandler: KeyHandler;
  private healthHandler: HealthHandler;
  private expiryHandler: ExpiryHandler;
  private gridHandler: GridHandler;
  private registerHandler: RegisterHandler;
  private repository: NodeRepository;
  private resourceManager: ResourceManager;
  private provider: Provider;
  private containerOrchestration: ContainerOrchestrationInterface;
  private exiting = false;
  private shutdownAfterJob = false;
  /** Set by `run()` while a real job executes; the benchmark never sets it. */
  private jobRunning = false;

  private sdk: Client;
  constructor(options: { [key: string]: any }) {
    configureJobRuntimeForNode();
    this.sdk = getSDK();

    const db = new DB(options.config).db;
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
    );

    this.provider = new Provider(
      this.containerOrchestration,
      this.repository,
      this.resourceManager,
    );

    this.apiHandler = new ApiHandler(
      this.sdk,
      this.repository,
      this.provider,
      options.port,
    );
    this.balanceHandler = new BalanceHandler(this.sdk);
    this.gridHandler = new GridHandler(this.sdk, this.repository);

    this.jobHandler = new JobHandler(this.sdk, this.provider, this.repository);
    this.marketHandler = new MarketHandler(this.sdk, this.provider, this.repository);
    this.runHandler = new RunHandler(this.sdk);

    this.keyHandler = new KeyHandler(this.sdk);

    this.healthHandler = new HealthHandler(
      this.sdk,
      this.containerOrchestration,
      this.marketHandler,
      this.keyHandler,
    );

    this.registerHandler = new RegisterHandler();

    this.expiryHandler = new ExpiryHandler(this.sdk);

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
    return this.sdk.solana.provider!.wallet.publicKey.toString();
  }

  public getSystemEnvironment(): string {
    return this.repository.getNodeInfo().system_environment;
  }

  async stop(): Promise<void> {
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
    await this.jobHandler.nodeStop();

    await this.marketHandler.clean();
    await this.runHandler.clean();

    // await this.jobHandler.stop();
    this.expiryHandler.stop();
    nodeAbortControllerSelector().refresh();
  }

  async start(): Promise<void> {
    if (await this.balanceHandler.balance()) {
      await this.balanceHandler.check(true);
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

  async setup(market: Market): Promise<void> {
    await this.resourceManager.resyncResourcesDB();
    await this.resourceManager.fetchMarketRequiredResources(market);
  }

  /**
   * Best effort: on failure jobs run without the sidecar, so it is shown to the
   * operator and reported off the node rather than stopping the node.
   */
  async pullJobRuntimeImage(): Promise<void> {
    try {
      await this.provider.pullJobRuntimeImage();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      console.error(
        `Failed to pull the job runtime image, jobs will run without it: ${failure.message}`,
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
          const { status, error } = await this.containerOrchestration.healthy();
          if (!status) {
            return false;
          }
          return true;
        };

        const run = await this.runHandler.startRunMonitoring(
          periodicHealthcheck,
        );

        /**
         * Once we have found a run in the queue, we want to stop this run monitoring
         */
        this.runHandler.stopRunMonitoring();

        /**
         * Once we have found a run in the run, we want to stop this market queue monitoring,
         * because this can come earlier than the market queue.
         */
        this.marketHandler.stopMarketQueueMonitoring();

        const jobAddress = run.account.job.toString();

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
              const task = TaskManagerRegistry.getInstance().get(jobAddress);
              if (task) {
                await task.stop(StopReasons.STOPPED);
              }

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
              jobAddress,
              this.jobHandler.accountEmitter,
              async () => {
                /**
                 * we now use the abort controller to close the container operations
                 */
                const task = TaskManagerRegistry.getInstance().get(jobAddress);
                if (task) {
                  await task.stop(StopReasons.EXPIRED);
                }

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
            await this.jobHandler.runWithErrorHandling();

            /**
             * Wait for the job to expire before continuing if the setup was successful.
             */
            // await this.expiryHandler.waitUntilExpired();

            resolvedStatus = await stopReason;
            this.jobRunning = false;
          }
        }

        if (!this.exiting) {
          /**
           * Upload the result and end the flow; also clean up flow.
           */
          await this.jobHandler.finish(run, resolvedStatus);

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

  public async monitorMarket() {
    const timeout = 30000;
    let firstMarketCheck = true;

    return new Promise((reject) => {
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
                    reject(
                      new Error('Market Timeout Error: node exited market'),
                    );
                  } else {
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

  public async maintenance() {
    this.jobHandler.clearOldJobs();
  }

  public exit() {
    this.exiting = true;
  }

  /**
   * Flip whether the node leaves the market loop once the current job
   * finishes, instead of re-queueing for the next one.
   */
  public toggleShutdownAfterJob(): boolean {
    this.shutdownAfterJob = !this.shutdownAfterJob;
    return this.shutdownAfterJob;
  }

  public shouldShutdownAfterJob(): boolean {
    return this.shutdownAfterJob;
  }

  public isRunningJob(): boolean {
    return this.jobRunning;
  }

  public async conclude() {
    const run = this.runHandler.getRun();

    if (run) {
      await this.jobHandler.finish(run, StopReasons.QUIT);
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
