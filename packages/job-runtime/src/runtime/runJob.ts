import path from 'path';
import { EventEmitter } from 'events';
import { LowSync } from 'lowdb';
import { JSONFileSync } from 'lowdb/node';
import {
  createIpfsClient,
  JobState,
  type FlowState,
  type Job,
  type JobDefinition,
} from '@nosana/kit';
import { createLoggingProxy, describeError } from '@nosana/common';
import {
  JOB_LABEL,
  NODE_LABEL,
  SERVICE_LABEL,
  selectContainerOrchestrationProvider,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import { createRuntimeTerminal } from '../api/runtime/terminal.js';
import { createJobRuntimeChain, servesOneJob } from '../chain.js';
import type { JobRuntimeServerConfig } from '../config.js';
import {
  deriveJobRuntimeStatus,
  describeFailure,
  isKnownVersion,
  JOB_RUNTIME_CONTAINER_PREFIX,
  JOB_RUNTIME_FILES,
  JOB_RUNTIME_HOST_SOCKET,
  JOB_RUNTIME_SEED_VERSION,
  type JobRuntimeResult,
  type JobRuntimeSeed,
  type JobRuntimeStatus,
} from '../host/contract.js';
import { HostClient } from '../host/HostClient.js';
import { hostAuthHeaders } from '../host/hostPorts.js';
import { JobDefinitionStrategySelector } from '../logistics/JobDefinitionStrategy.js';
import { ResultReturnStrategySelector } from '../logistics/ResultReturnStrategy.js';
import { ContainerProvider } from '../provider/ContainerProvider.js';
import type { JobResources } from '../provider/ports.js';
import { FileResourceRecords } from '../resources/FileResourceRecords.js';
import { ImageCache } from '../resources/ImageCache.js';
import { createJobResources } from '../resources/jobResources.js';
import { MultiProgressBarReporter } from '../resources/multiProgressBarReporter.js';
import { ProgressBarReporter } from '../resources/progressBarReporter.js';
import { collectProtectedJobResources } from '../resources/protectedJobResources.js';
import {
  DiskSpaceReclaimer,
  HOURLY_RECLAIM_INTERVAL_MS,
} from '../resources/reclaimDiskSpace.js';
import { VolumeCache } from '../resources/VolumeCache.js';
import { createGpuSampler } from '../provider/gpu/gpuSampler.js';
import { SshAccessManager } from '../provider/SshAccessManager.js';
import { sshSidecarFilters } from '../provider/sshSidecar.js';
import { JobRuntimeServer } from '../server.js';
import { FlowStore, type FlowStoreData } from '../store/FlowStore.js';
import { createInitialFlow } from '../taskManager/helpers/createInitialFlow.js';
import { configureJobRuntime } from '../taskManager/runtimeConfig.js';
import TaskManager, { StopReasons, type StopReason } from '../taskManager/TaskManager.js';
import { TaskManagerRegistry } from '../taskManager/TaskManagerRegistry.js';
import { checkJobDefinition } from './checkJobDefinition.js';
import { cleanupJobResources } from './cleanupJobResources.js';
import { JobRevisionRunner } from './JobRevisionRunner.js';
import { retrieveJobDefinitionWithRetry } from './retrieveJobDefinition.js';
import { RuntimeLog } from './RuntimeLog.js';
import { LogStream, StateStream } from './streams.js';
import { abortable, retry } from '../utils/abort.js';
import { readJson } from '../utils/files.js';

/**
 * Retry cadence for resolving the job onchain. The node starts the sidecar as
 * soon as it claims the job, when an RPC may still lag; bounded so a sidecar
 * that cannot reach one fails the job visibly instead of waiting out its
 * expiry.
 */
const RESOLVE_RETRY_DELAY_MS = 5_000;
const RESOLVE_RETRY_ATTEMPTS = 30;

/** At most one status sent a second while the job runs. */
const STATUS_REPORT_INTERVAL_MS = 1_000;

/**
 * The sidecar's own stop at the job's expiry, for when the node missed it
 * (it was down then): this long after the deadline onchain, so the node,
 * which stops the job at it, normally does first. At the deadline the job is
 * read again, as a timeout extension moves it; a read that keeps failing is
 * tried again later rather than taken for an expiry.
 */
const EXPIRY_BACKSTOP_MARGIN_MS = 2 * 60_000;
const EXPIRY_CHECK_ATTEMPTS = 3;
const EXPIRY_RECHECK_MS = 60_000;
/** The longest a timer waits (2^31 - 1 ms); a later deadline is waited for in steps. */
const MAX_TIMER_MS = 2_147_483_647;

/** What a job ended before any definition was resolved is recorded with. */
const NO_DEFINITION = { ops: [] } as unknown as JobDefinition;

export interface JobRuntime {
  /**
   * Resolves once the job is over and its last status, the result, handed to
   * the node, or given up on (see HostClient.reportStatus).
   */
  readonly done: Promise<void>;
  /**
   * Stops the job (as the node quitting would), closes the API and removes
   * the frpc that published it.
   */
  close(): Promise<void>;
}

/**
 * Runs one onchain job, from its address alone: the counterpart, in a
 * container beside the node, of the runtime a confidential VM runs.
 *
 * The node claimed the job and started this sidecar with its address. The
 * sidecar resolves the rest itself, with no wallet: the job onchain (owner,
 * node, definition hash), the definition on IPFS and its send logistics. It
 * serves the job API at `<job>.<frp server>` through its own frpc, pulls the
 * images and downloads the resources, runs the operations, applies the
 * receive logistics and pins the result. It works on a copy of the node's
 * cache records, from the seed, and writes back what it changed in the job's
 * directory. Its status goes to the node over the job runtime socket, ending
 * with the result's hash for the node to submit onchain; the node's signature
 * on the job address and the job's stop come back over it.
 *
 * An inline run (the node's market benchmark, `nosana node run`) has no job
 * onchain and no poster: the definition is in the seed, there is no job API
 * to serve, and the finished flow state goes back to the node whole instead
 * of being pinned.
 */
export async function runJob(config: JobRuntimeServerConfig): Promise<JobRuntime> {
  const job = config.jobAddress;
  const host = new HostClient(path.join(config.hostDir, JOB_RUNTIME_HOST_SOCKET));

  const seedFile = path.join(config.hostDir, JOB_RUNTIME_FILES.seed);
  const seed = readJson<JobRuntimeSeed>(seedFile);
  if (!seed) throw new Error(`The node left no seed for job ${job} at ${seedFile}`);
  if (!isKnownVersion(seed.version, JOB_RUNTIME_SEED_VERSION)) {
    await refuseSeed(host, job, seed.version);
  }
  const inline = seed.inline;

  configureJobRuntime({
    frpsServerAddress: config.frp.serverAddr,
    version: config.nodeVersion,
    onError: (report) =>
      console.error(`${report.error_type}: ${report.error_message}`),
  });

  // On the data volume, so a restarted sidecar resumes the job. Not lowdb's
  // JSONFileSyncPreset, which keeps nothing on disk under NODE_ENV=test.
  const db = new LowSync<FlowStoreData>(
    new JSONFileSync(path.join(config.dataDir, 'job.json')),
    { flows: {} },
  );
  db.read();
  // Logged like the node's repository: workload stdout reaches `/log` from
  // its displayLog calls.
  const store = createLoggingProxy(new FlowStore(db));

  const logStream = new LogStream(job);
  const runtimeLog = new RuntimeLog(job, logStream, config.console);

  // Logged like the node's: network, pull and container lifecycle lines in
  // `/log`. Everything it starts is the job's on this node, by label, which
  // is how the node finds what is left of it.
  const orchestration: ContainerOrchestrationInterface = createLoggingProxy(
    selectContainerOrchestrationProvider(
      config.containerRuntime,
      config.dockerSocket,
      config.gpu,
      config.teeRuntime,
      {
        labels: { [JOB_LABEL]: job, [NODE_LABEL]: config.nodeAddress },
        pullProgress: () => createLoggingProxy(new MultiProgressBarReporter()),
      },
    ),
  );

  const records = new FileResourceRecords(
    seed.resources,
    path.join(config.hostDir, JOB_RUNTIME_FILES.resources),
  );
  const targetFreeGb = seed.resources.minDiskSpaceGb ?? 0;

  // Who the job is for, its onchain IPFS definition (which carries receive
  // logistics), and the definition currently executing (for disk-reclaim protection).
  let project = '';
  let envelope: JobDefinition | undefined;
  let activeDefinition: JobDefinition | undefined;

  const imageCache = new ImageCache(orchestration, records, seed.resources.marketImages);
  const infraImages = [config.frp.containerImage, config.resourceManagerImage];
  let volumeCache: VolumeCache;

  const protectedResources = () =>
    collectProtectedJobResources(
      store.getFlow(job)?.jobDefinition ?? activeDefinition,
      {
        project: project || undefined,
        infraImages,
        activeVolumes: volumeCache?.activeProtectedVolumes,
      },
    );

  const reclaimer = new DiskSpaceReclaimer({
    orchestration,
    records,
    getMarketImages: () => imageCache.marketImages,
    getMarketVolumes: () => volumeCache.marketVolumeKeys,
    protectedImages: () => protectedResources().images,
    protectedVolumes: () => protectedResources().volumes,
  });

  volumeCache = new VolumeCache(orchestration, records, config.resourceManagerImage, {
    marketVolumes: seed.resources.marketVolumes,
    progressBarReporter: createLoggingProxy(new ProgressBarReporter()),
    reclaimSocketDir: config.hostDir,
    onReclaim: (neededBytes) => reclaimer.reclaim(targetFreeGb, true, { neededBytes }),
  });

  const resources = createJobResources(
    orchestration,
    imageCache,
    volumeCache,
    store,
    { reclaimer, targetFreeGb },
  );

  const reclaimTimer = setInterval(() => {
    void reclaimer.reclaim(targetFreeGb, true).catch((error) => {
      console.error(`Periodic disk reclamation failed: ${describeError(error)}`);
    });
  }, HOURLY_RECLAIM_INTERVAL_MS);
  reclaimTimer.unref();
  const stopReclaimTimer = () => clearInterval(reclaimTimer);

  // An inline run has no job onchain to resolve or serve.
  const chain =
    config.kind === 'onchain'
      ? createJobRuntimeChain(config.network, config.rpcUrl)
      : undefined;
  const events = new EventEmitter();

  const sshAccess = new SshAccessManager(store, (jobId) =>
    orchestration.getContainersByLabels(sshSidecarFilters(jobId), { all: true }),
  );
  const provider = new ContainerProvider(
    orchestration,
    store,
    resources,
    (jobId, sidecar) => sshAccess.prepare(jobId, sidecar),
    { frp: config.frp, gpu: createGpuSampler(), noSwap: inline?.noSwap === true },
  );

  // Aborts what is in flight when the node stops the job: resolution, the
  // api-listen waits, requests to the node.
  const stopping = new AbortController();
  let stopReason: StopReason | undefined;
  let result: JobRuntimeResult | undefined;
  let serviceReady = false;
  const revisions = new JobRevisionRunner(job, store, provider, sshAccess, stopping.signal);

  // One status in flight at a time, so none overtakes another; behind it
  // waits only the latest. Nothing but finish() waits for a send.
  let reportTimer: NodeJS.Timeout | undefined;
  let waiting: JobRuntimeStatus | undefined;
  let sending = Promise.resolve();
  const reportNow = (): Promise<void> => {
    clearTimeout(reportTimer);
    reportTimer = undefined;
    const isQueued = waiting !== undefined;
    waiting = deriveJobRuntimeStatus(store.getFlowState(job), result);
    if (!isQueued) sending = sending.then(sendWaiting);
    return sending;
  };
  const sendWaiting = async () => {
    const status = waiting;
    waiting = undefined;
    if (status) await sendStatus(host, job, status);
  };
  const reportSoon = () => {
    reportTimer ??= setTimeout(() => void reportNow(), STATUS_REPORT_INTERVAL_MS);
  };

  // The expiry backstop (watchExpiry) has done its part once the job is
  // stopping or over.
  let expiryTimer: NodeJS.Timeout | undefined;
  const expiryWatch = new AbortController();
  const endExpiryBackstop = () => {
    clearTimeout(expiryTimer);
    expiryWatch.abort();
  };

  const stop = (reason: StopReason) => {
    endExpiryBackstop();
    stopReason ??= reason;
    stopping.abort(reason);
    revisions.stopActive(reason);
  };

  // The node's stop: expiry, a stop onchain, the node quitting.
  void host
    .waitForStop(stopping.signal)
    .then(stop)
    .catch(() => undefined);

  // The poster's `POST /stop`: the job ends early as it would at its
  // expiry, and the node submits its result once this sidecar exits.
  events.on('stop-job', (id: string) => {
    if (id === job) stop(StopReasons.EXPIRED);
  });

  // Served before anything is resolved: an api-listen poster POSTs the
  // definition here, and auth resolves the job's owner per request. An
  // inline run has no poster to serve.
  const server = chain ? await serveJobApi(chain) : undefined;

  async function serveJobApi(
    onchain: NonNullable<typeof chain>,
  ): Promise<JobRuntimeServer> {
    const server = new JobRuntimeServer(
      {
        flows: store,
        tasks: TaskManagerRegistry.getInstance(),
        chainJobs: servesOneJob(job, onchain.chainJobs),
        auth: onchain.auth,
        events,
        logStream,
        stateStream: new StateStream(store),
        serviceStatus: () => (serviceReady ? 'ONLINE' : 'OFFLINE'),
        ssh: sshAccess,
        terminal: createRuntimeTerminal(orchestration),
        network: config.network,
        teeRuntime: config.teeRuntime,
        updateJobDefinition: (def) =>
          revisions.requestUpdate(def, (msg) => runtimeLog.phase('info', msg)),
      },
      job,
    );
    const listening = await server.listen(config.port);
    console.log(`Job API listening on :${listening}`);

    // Not waited for: resolving the job does not need it.
    void publishJobApi(provider, resources, config, job).then(
      () => console.log(`Job API published at https://${job}.${config.frp.serverAddr}`),
      (error) => console.error(`Failed to publish the job API: ${describeError(error)}`),
    );
    return server;
  }

  const done = (async () => {
    try {
      const resolved = await resolveJob();
      if (!resolved) return stoppedBeforeRun();
      project = resolved.project;
      if (resolved.onchain) watchExpiry(resolved.onchain);

      const existing = store.getFlow(job);
      let definition: JobDefinition | undefined;

      if (existing && existing.state.status !== 'waiting-for-job-definition') {
        envelope = resolved.onchain && store.getEnvelope(job);
        // Over before this sidecar restarted: only its result is left.
        if (existing.state.endTime) return;
        // A sidecar restarted mid-job takes the job up from its records.
        definition = await revisions.resumeDefinition(project);
      } else {
        if (resolved.onchain) {
          envelope = await resolveEnvelope(resolved.onchain);
          if (!envelope) return stoppedBeforeRun();
          store.setEnvelope(job, envelope);
          definition = await resolveDefinition(envelope);
        } else {
          definition = resolved.definition;
        }
        if (!definition || !validate(definition)) return;
      }

      activeDefinition = definition;
      await revisions.run(project, resolved.host, definition, {
        execute: runTaskManager,
        onBeforeStart: () => { serviceReady = false; },
        onInterruptedUpdate: () => endFlow('stopped'),
      });
    } catch (error) {
      runtimeLog.phase('error', `Job failed: ${describeError(error)}`);
      endFlow('failed', error);
    }
  })().then(finish);

  /** What is left once the job is over: its result, for the node. */
  async function finish(): Promise<void> {
    stopReclaimTimer();
    endExpiryBackstop();
    await cleanupJobResources(orchestration, job, store.getJobDefinitions(job));
    summarise();

    // Whatever ended the job, expiry and the node quitting included: the
    // poster's result is delivered all the same.
    let resultState: FlowState = store.getReportedFlowState(job);
    if (envelope?.logistics?.receive?.type) {
      resultState = await deliverResult(envelope, resultState);
    }

    // An inline run's state is the node's alone: it goes back whole, and
    // nothing of it is published.
    result = chain ? await pinResult(resultState) : { state: resultState };
    await reportNow();
  }

  /**
   * Who the job is for and runs on, and what to run: an onchain job from the
   * chain (its definition comes after, from IPFS), an inline run from the
   * node. Undefined when the job was stopped meanwhile.
   */
  async function resolveJob(): Promise<
    | { project: string; host: string; onchain: Job; definition?: undefined }
    | { project: string; host: string; onchain?: undefined; definition: JobDefinition }
    | undefined
  > {
    try {
      if (!chain) {
        if (!inline) throw new Error('The seed of an inline run carries no definition');
        return { project: inline.project, host: inline.host, definition: inline.definition };
      }

      console.log(`▶ Resolving job ${job} onchain`);
      const onchain = await retry(() => chain.getJob(job), {
        attempts: RESOLVE_RETRY_ATTEMPTS,
        delayMs: RESOLVE_RETRY_DELAY_MS,
        signal: stopping.signal,
        onFailure: (error, tries) =>
          console.error(
            `attempt ${tries}/${RESOLVE_RETRY_ATTEMPTS} failed: ${describeError(error)}`,
          ),
      });
      return { project: onchain.project, host: onchain.node, onchain };
    } catch (error) {
      if (stopping.signal.aborted) return undefined;
      throw error;
    }
  }

  /**
   * Stops the job a little after its deadline onchain (see
   * EXPIRY_BACKSTOP_MARGIN_MS), should the node not have by then: from the
   * time its run started and its timeout, read again at the deadline for an
   * extension. A job that is over onchain by then (completed, stopped) is
   * stopped too. None for a job that is not running onchain yet.
   */
  function watchExpiry(onchainJob: Job): void {
    // The run account's time and the job's timeout are typed number | bigint
    // (numbers, as the kit reads them); a bigint does not add to a number.
    const timeStart = Number(onchainJob.timeStart);
    if (!timeStart) return;

    const schedule = (at: number) => {
      if (expiryWatch.signal.aborted) return;
      const delay = Math.min(Math.max(at - Date.now(), 0), MAX_TIMER_MS);
      expiryTimer = setTimeout(() => void check(), delay);
      expiryTimer.unref();
    };
    const deadline = (timeout: number | bigint) =>
      (timeStart + Number(timeout)) * 1000 + EXPIRY_BACKSTOP_MARGIN_MS;

    const check = async () => {
      let current: Job;
      try {
        current = await retry(() => chain!.getJob(job), {
          attempts: EXPIRY_CHECK_ATTEMPTS,
          delayMs: RESOLVE_RETRY_DELAY_MS,
          signal: expiryWatch.signal,
        });
      } catch (error) {
        if (expiryWatch.signal.aborted) return;
        console.error(
          `Could not read job ${job} at its expiry, checking again shortly: ${describeError(error)}`,
        );
        return schedule(Date.now() + EXPIRY_RECHECK_MS);
      }
      if (expiryWatch.signal.aborted) return;

      if (isOverOnchain(current.state)) {
        runtimeLog.phase(
          'info',
          `Job ${job} is over onchain (${JobState[current.state]}); stopping it`,
        );
        return stop(StopReasons.STOPPED);
      }
      // The run's start does not move; the timeout does, when extended.
      const at = deadline(current.timeout);
      if (at > Date.now()) return schedule(at);

      runtimeLog.phase('info', `The node missed the expiry of job ${job}; stopping it`);
      stop(StopReasons.EXPIRED);
    };

    schedule(deadline(onchainJob.timeout));
  }

  /**
   * Ends the flow from outside its operations (stopped, refused, failed),
   * recording it first when nothing ran far enough to.
   */
  function endFlow(status: string, error?: unknown, definition = envelope): void {
    if (!store.getFlow(job)) {
      store.setflow(
        job,
        createInitialFlow(job, project, definition ?? NO_DEFINITION, [], status, Date.now()),
      );
    }
    if (error === undefined) store.updateflowState(job, { status });
    else store.updateflowStateError(job, { status, error });
    store.updateflowState(job, { endTime: store.getFlowState(job).endTime ?? Date.now() });
  }

  function stoppedBeforeRun(): void {
    runtimeLog.phase('info', `Job ${job} was stopped before it ran`);
    endFlow('stopped');
  }

  async function runTaskManager(task: TaskManager): Promise<void> {
    TaskManagerRegistry.getInstance().register(job, task);
    task.getEventsEmitter().on('flow:updated', reportSoon);
    task.getEventsEmitter().on('op:event', ({ type }: { type: string }) => {
      if (type === 'healthcheck:startup:success') serviceReady = true;
    });

    task.bootstrap();
    if (stopReason) {
      await task.stop(stopReason);
      endFlow('stopped');
      return;
    }

    runtimeLog.phase('info', `Running job ${job}`);
    await task.start();
  }

  /** The onchain definition; undefined when the job was stopped meanwhile. */
  async function resolveEnvelope(onchainJob: Job): Promise<JobDefinition | undefined> {
    runtimeLog.phase('process', 'Resolving job definition');
    const ipfs = createIpfsClient();
    // The kit reads an unset hash onchain as none.
    const { ipfsJob } = onchainJob;
    const envelope = await abortable(
      ipfsJob
        ? retrieveJobDefinitionWithRetry((hash) => ipfs.retrieve<JobDefinition>(hash), ipfsJob)
        : Promise.reject(new Error(`Job ${job} has no definition onchain`)),
      stopping.signal,
    ).catch((error) => {
      if (stopping.signal.aborted) return undefined;
      runtimeLog.phase('error', 'Job definition retrieval failed');
      throw error;
    });
    if (envelope) runtimeLog.phase('success', 'Job definition retrieved successfully');
    return envelope;
  }

  /** The definition the operations run: the envelope's, or its send logistics'. */
  async function resolveDefinition(envelope: JobDefinition): Promise<JobDefinition | undefined> {
    const send = envelope.logistics?.send;
    if (!send?.type) return envelope;

    store.setflow(
      job,
      createInitialFlow(job, project, envelope, [], 'waiting-for-job-definition', Date.now()),
    );
    void reportNow();

    try {
      return await abortable(
        new JobDefinitionStrategySelector(events, hostAuthHeaders(host, stopping.signal))
          .selectStrategy(send.type)
          .load(job, send.args),
        stopping.signal,
      );
    } catch (error) {
      if (stopping.signal.aborted) stoppedBeforeRun();
      else endFlow('logistics-error', error);
      return undefined;
    }
  }

  function validate(definition: JobDefinition): boolean {
    runtimeLog.phase('process', 'Validating job definition');

    const checked = checkJobDefinition(definition, {
      teeRuntime: config.teeRuntime,
    });
    if (checked.ok) {
      runtimeLog.phase('success', 'Job definition validated successfully');
      return true;
    }

    runtimeLog.phase('error', 'Job definition validation failed');
    endFlow('validation-error', checked.error, definition);
    return false;
  }

  /**
   * The node's receive logistics: park the flow as `waiting-for-result`
   * (still running, for the node), have the poster's endpoint or GET collect
   * the real result, and pin only the outcome publicly.
   */
  async function deliverResult(envelope: JobDefinition, state: FlowState): Promise<FlowState> {
    const receive = envelope.logistics!.receive!;
    const originalStatus = state.status;
    const blankResult: FlowState = {
      status: originalStatus,
      startTime: state.startTime,
      endTime: state.endTime,
      opStates: [],
      errors: state.errors ?? [],
    };

    store.updateflowState(job, { status: 'waiting-for-result' });
    void reportNow();
    try {
      // Not the stop's signal: the job has stopped by now, delivery has not.
      await new ResultReturnStrategySelector(events, hostAuthHeaders(host))
        .selectStrategy(receive.type)
        .load(job, receive.args, state, originalStatus);
    } catch (error) {
      store.updateflowStateError(job, { error });
      blankResult.errors?.push(error as string);
    } finally {
      store.updateflowState(job, { status: originalStatus });
    }
    return blankResult;
  }

  async function pinResult(state: FlowState): Promise<JobRuntimeResult> {
    runtimeLog.phase('process', 'Publishing the job result');
    try {
      const ipfsHash = await createIpfsClient().pin(state as object);
      runtimeLog.phase('success', `Published the job result: ${ipfsHash}`);
      return { ipfsHash };
    } catch (error) {
      const message = `Failed to publish the job result: ${describeError(error)}`;
      runtimeLog.phase('error', message);
      return { error: message };
    }
  }

  /** One line per operation, and why it failed if it did. */
  function summarise(): void {
    const status = deriveJobRuntimeStatus(store.getFlowState(job));
    console.log(
      `${status.phase === 'success' ? '✔' : '✖'} Job ${status.status} — exit ${status.exitCode ?? '?'}`,
    );
    for (const op of status.opStates) {
      console.log(`  • ${op.operationId ?? '?'}: ${op.status ?? '?'} (exit ${op.exitCode ?? '?'})`);
    }
    const failure = describeFailure(status);
    if (status.phase === 'failed' && failure) console.log(`  ✖ ${failure}`);
  }

  void reportNow();

  return {
    done,
    async close() {
      stopReclaimTimer();
      stop(StopReasons.QUIT);
      await done.catch(() => undefined);
      runtimeLog.close();
      await server?.close();
      if (server) {
        await orchestration
          .stopAndDeleteContainer(jobApiFrpcName(job))
          .catch(() => undefined);
      }
    },
  };
}

/**
 * Refuses a seed this sidecar cannot read, from a node newer than itself. It
 * sends a last status whose result is the reason, so the node does not start
 * it again, and pins the outcome with that reason itself.
 */
async function refuseSeed(host: HostClient, job: string, version: unknown): Promise<never> {
  const message =
    `The seed of job ${job} is version ${String(version)}; this job runtime ` +
    `reads up to version ${JOB_RUNTIME_SEED_VERSION}`;
  const now = Date.now();
  await host
    .reportStatus(
      deriveJobRuntimeStatus(
        { status: 'failed', startTime: now, endTime: now, opStates: [], errors: [] },
        { error: message },
      ),
    )
    .catch((error) =>
      console.error(`The node did not take the refusal of job ${job}: ${describeError(error)}`),
    );
  throw new Error(message);
}

/** Hands the node a status; one it does not take is logged, not thrown. */
async function sendStatus(host: HostClient, job: string, status: JobRuntimeStatus): Promise<void> {
  try {
    await host.reportStatus(status);
  } catch (error) {
    const reason = describeError(error);
    console.error(
      status.result
        ? `The node did not take the result of job ${job}; exiting all the same: ${reason}`
        : `Could not send the status of job ${job} to the node: ${reason}`,
    );
  }
}

/** A job completed or stopped onchain. */
function isOverOnchain(state: JobState): boolean {
  return state === JobState.COMPLETED || state === JobState.STOPPED;
}

/**
 * Publishes the job API at `<job>.<frp server>`: frpc beside the sidecar on
 * the gateway network, pointed at the sidecar's name on it. A sidecar that
 * restarted finds the previous one and replaces it.
 */
async function publishJobApi(
  provider: ContainerProvider,
  resources: JobResources,
  config: JobRuntimeServerConfig,
  job: string,
): Promise<void> {
  const name = JOB_RUNTIME_CONTAINER_PREFIX + job;
  const frpc = provider.generateFrpcContainerConfig(
    name,
    { NOSANA_GATEWAY: {} },
    { id: job, jobDefinition: {} },
    [
      {
        name,
        localIp: name,
        localPorts: config.port.toString(),
        customDomain: `${job}.${config.frp.serverAddr}`,
      },
    ],
    false,
    undefined,
  );

  await resources.pullImage(config.frp.containerImage);
  await provider.containerOrchestration.stopAndDeleteContainer(frpc.name);
  await provider.containerOrchestration.runFlowContainer(config.frp.containerImage, {
    ...frpc,
    restart_policy: 'on-failure',
    labels: {
      [JOB_LABEL]: job,
      [SERVICE_LABEL]: 'job-runtime-frpc',
    },
  });
}

/** The frpc publishing the job API (see generateFrpcContainerConfig). */
function jobApiFrpcName(job: string): string {
  return `frpc-${JOB_RUNTIME_CONTAINER_PREFIX}${job}`;
}
