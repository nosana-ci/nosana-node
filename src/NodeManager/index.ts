
import { ApiHandler } from './node/api/ApiHandler.js';
import { BasicNode } from './node/Node.js';
import { createLoggingProxy } from '@nosana/common';
import { state } from './monitoring/state/NodeState.js';
import { stateStreaming } from './monitoring/streaming/StateStreamer.js';
import { log } from './monitoring/log/NodeLog.js';
import { logStreaming } from './monitoring/streaming/LogStreamer.js';
import { consoleLogging } from './monitoring/log/console/ConsoleLogger.js';
import { validateCLIVersion } from '../version/index.js';
import { updateWatcher } from '../version/updateWatcher.js';
import { checkForMaintenance } from './checkForMaintenance.js';
import { ping } from './monitoring/ping/PingHandler.js';
import { LogMonitoringRegistry } from './monitoring/LogMonitoringRegistry.js';
import { IN_JOB_LOOP_ENV } from '../exitCodes.js';
import { reportError } from './monitoring/reportError.js';
import { reportPodmanDiagnostics } from './monitoring/reportPodmanDiagnostics.js';
import { OperatorInput } from './input/OperatorInput.js';
import { clearDrain, drainRequested } from './node/drain.js';

export default class NodeManager {
  private node: BasicNode;
  private apiHandler: ApiHandler;
  private exiting = false;
  private apiStarted = false;
  private signalled = false;
  private configLocation: string;
  private operatorInput = new OperatorInput();

  /**
   * Seeded from the environment so the loop survives the process being
   * replaced by an update.
   */
  public inJobLoop = process.env[IN_JOB_LOOP_ENV] === 'true';

  constructor(options: { [key: string]: any }) {
    this.configLocation = options.config;
    this.node = createLoggingProxy(new BasicNode(options));

    /**
     * the node class makes the api but we pass the api to the NodeManager class
     * because we want the api to be independent from nodes restarts
     */
    this.apiHandler = this.node.api();
    this.apiHandler.nodeManager = this;

    this.handleProcessExit();
    this.handleOperatorInput();
  }

  async init(): Promise<void> {
    /**
     * setup state that any instance can listen to, state produced from the node via logging proxies.
     * set up node state processing, observers can connect to it and received state
     * updates of the node.
     */
    state(this.node.node());

    /**
     * this is one of the subscriber to @function state(),
     * this sends states over websockets to the job poster or external services
     */
    stateStreaming(this.node.node());

    /**
     * set up log listening, any instance can listen to log produces from the node
     * the logs are produces from the log proxy
     */
    log();

    /**
     * this is one of the subscriber to @function log(),
     * the send the log over websocket to job poster or any external service
     */
    logStreaming(this.node.node());

    /**
     * this is one of the subscriber to @function log()
     * this prints the logs to the console.
     */
    consoleLogging();

    /**
     * collect the diagnostics the podman container leaves in the shared
     * directory, which has no other route off the node
     */
    reportPodmanDiagnostics(this.configLocation);

    /**
     * answer /node/info locally already: the node may wait for SOL or its
     * registration below, and that is readable here
     */
    if (!this.apiStarted) {
      await this.apiHandler.preventMultipleApiStarts();
      await this.apiHandler.listenLocally();
    }

    /**
     * start
     *
     * this includes setting up everything in the node including
     * the node api, initializing everything that needs to be initialized
     */

    await this.node.start();

    /**
     * start the api of the node and register all the routes of the nodes,
     * we call this here in the init so the api survives restarts between jobs
     */
    if (!this.apiStarted) {
      await this.apiHandler.start();

      /**
       * ping
       *
       * make a call to the backend per interval to show live ness to the backend
       */
      await ping();

      this.apiStarted = true;
    }
  }

  async start(marketArg?: string): Promise<void> {
    this.exiting = false;

    if (this.inJobLoop) {
      await Promise.all([validateCLIVersion(true), checkForMaintenance(true)]);
    }

    /**
     * live job
     *
     * a run this node still holds is a job that carried on in its runtime
     * while the node restarted (for an update, say). The node goes straight
     * to taking it over: it requests no market, as the host manager can answer
     * with a benchmark, which would run next to the job and compete for its GPU.
     */
    const liveJob = await this.node.liveJob();

    /**
     * drain
     *
     * asked to stop before the next job (see drain.ts); this is also where
     * every job cycle starts again, so a job that runs is finished first
     */
    if (!liveJob && drainRequested(this.configLocation)) {
      return await this.shutdown();
    }

    /**
     * job runtime image
     *
     * pulled first, before the market is requested: the benchmark the host
     * manager can answer with runs in a sidecar too, and neither it nor a
     * job's sidecar should wait on a registry
     */
    await this.node.pullJobRuntimeImage();

    /**
     * market
     *
     * request a market to join from the host manager,
     * we can pass a requested market or let the host manager recommend us one
     */
    let market;
    if (!marketArg && !liveJob) {
      market = await this.node.requestMarket();
    }

    /**
     * healthcheck
     *
     * this checks the health of the container tech,
     * the connectivity, and every other critical system.
     */
    if (!(await this.node.healthcheck())) {
      /**
       * start
       *
       * recursively start the the process again by calling the restart function
       */
      return await this.restart(marketArg);
    }

    /**
     * setup
     *
     * this sets up everything need, downloads needed resources ...
     * a live job gets the resync and the sweep, which spare it, but not the
     * market's resources: it needs none, and its sidecar has the cache
     */
    if (market || liveJob) {
      await this.node.setup(liveJob);
    }
    if (market) {
      await this.node.fetchMarketResources(market);
    }

    /**
     * this variable was added to know when the node has gone past the setup/checks stages
     * and is now starting job work and queueing,
     * this is mainly put that we want to report error and end the node only when it hasn't passed
     * these stages else we want to restart the node process on error
     */
    this.inJobLoop = true;

    /**
     * From here on a release is installed as it comes and switched to at the
     * next point leaving costs the job nothing (see UpdateWatcher).
     */
    updateWatcher.start();

    if (!(await this.node.isApiActive())) {
      throw new Error("Node API is detected offline");
    }
    /**
     * pending
     *
     * This checks for pending jobs that were assigned to the node.
     * If the node was shut down and did not pick up a job,
     *
     * NT: If there is no pending job it is sent to the queue
     */
    if (!(await this.node.pending())) {
      /**
       * queue
       *
       * Enter the queue to wait for a job since we have no pending jobs.
       */
      await this.node.queue(market ? market.address.toString() : marketArg);
    }

    /**
     *
     * This starts two parallel tasks:
     * 1. monitorMarket() - Watches for market removal and can trigger a restart.
     * 2. run() - Waits for and executes the actual job when assigned.
     *
     * Whichever completes first determines the flow:
     * - If a job is received and run() completes, the node proceeds normally.
     * - If monitorMarket() detects no activity within a timeout, it triggers a restart.
     *
     * NT: run() is the primary job execution path. monitorMarket() is a background safeguard.
     */
    /**
     * Listen for operator keys only for this job cycle. Any interactive
     * prompt (registration, the health check question) has run by now and
     * released stdin; a prompt resets raw mode and pauses stdin, which would
     * silently end a listener armed earlier.
     */
    this.operatorInput.start();

    await Promise.race([this.node.monitorMarket(), this.node.run()]);

    /**
     * The operator confirmed (with the `s` key) a clean stop once this job
     * was done, rather than another cycle.
     */
    if (await this.node.shouldShutdownAfterJob()) {
      await this.shutdown();
    }

    /**
     * start
     *
     * recursively start the the process again by calling the restart function
     */
    return await this.restart(marketArg);
  }

  async stop() {
    this.exiting = true;

    try {
      /**
       * stop api
       *
       * we want to stop the api server, we only do this on complete shutdown and not
       * restarts after jobs
       */
      await this.apiHandler.stop();
    } catch (error) { }

    /**
     * check if the node exists then stop the node, this will involve killing and cleaning
     * the processes.
     */
    if (this.node) {
      await this.node.stop();
    }

    state(this.node.node()).clear();
    stateStreaming(this.node.node()).clear();
    logStreaming(this.node.node()).clear();

    this.exiting = false;
  }

  /**
   * clean is different from stop as it does not stop the API
   * it doesn't quit a job or leave a market, it just clears instances from the handlers
   */
  async clean() {
    this.exiting = true;

    this.operatorInput.stop();

    /**
     * check if the node exists then clean the processes.
     */
    if (this.node) {
      await this.node.clean();
    }

    stateStreaming(this.node.node()).clear();
    logStreaming(this.node.node()).clear();

    this.exiting = false;
  }

  async restart(marketArg?: string) {
    if (this.exiting) return;
    this.exiting = true;
    // this.node.exit();

    /**
     * clean
     *
     * clean the node, clear up data, clean processes and operations
     */
    await this.clean();

    /**
     * delay
     *
     * put a delay of seconds to space out restarting
     */
    await this.node.restartDelay(10);

    /**
     * start
     *
     * start the process of this manager
     */
    await this.start(marketArg);
  }

  async delay(sec: number) {
    await this.node.restartDelay(sec);
  }

  /** Asked to stop, which is not a failure to restart on. */
  isStopping(): boolean {
    return this.signalled;
  }

  async error() {
    if (this.exiting) return;
    this.exiting = true;
    this.node.exit();
  }

  /** Stop the node for good and leave the process. */
  private async shutdown() {
    LogMonitoringRegistry.getInstance().setLoggable(true);

    this.signalled = true;

    if (this.exiting) return;
    this.exiting = true;

    this.operatorInput.stop();
    this.node.exit();

    await this.stop();
    clearDrain(this.configLocation); // only now: whoever asked waits for this to see the node out
    process.exit();
  }

  /**
   * Operator keys. `s` asks to stop after the current job and `y` confirms
   * it (see StopAfterJob). They only count while a real job executes (the
   * running-job line is on screen); setup, benchmarks, queueing and the
   * result upload ignore them. Listening starts per job cycle in `start()`,
   * see there.
   */
  private handleOperatorInput() {
    this.operatorInput.on('key', (key: string) => {
      if (!this.node.isRunningJob()) return;
      if (this.node.stopAfterJobKey(key) === 'rejecting') void this.node.rejectExtensions();
    });
  }

  /**
   * Set up handling for process exit signals
   */
  private handleProcessExit() {
    const exitHandler = () => this.shutdown();

    process.on("SIGINT", exitHandler); // Handle Ctrl+C
    process.on("SIGTERM", exitHandler); // Handle termination signals

    // log crashes
    process.on("unhandledRejection", async (reason, p) => {
      try {
        const e = reason as any;
        await reportError({
          error_type: "unhandledRejection",
          error_name: e.name,
          error_message: e.message,
          error_stack: e.stack ?? e.trace,
        });
      } catch (_) { }
    });
    process.on("uncaughtException", async (reason) => {
      try {
        const e = reason as any;
        await reportError({
          error_type: "uncaughtException",
          error_name: e.name,
          error_message: e.message,
          error_stack: e.stack ?? e.trace,
        });
      } catch (_) { }
    });
  }
}

