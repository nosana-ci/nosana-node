import type { Flow, FlowState, JobDefinition } from '@nosana/kit';

import { JobDefinitionUpdateError } from '../api/routes/postJobDefinition.js';
import type { ContainerProvider } from '../provider/ContainerProvider.js';
import {
  SshAccessError,
  type SshAccessManager,
} from '../provider/SshAccessManager.js';
import type { FlowStore } from '../store/FlowStore.js';
import { createInitialFlow } from '../taskManager/helpers/createInitialFlow.js';
import { outlivesRevision } from '../taskManager/helpers/outlivesRevision.js';
import { TaskLogStore } from '../taskManager/loggers/TaskLogStore.js';
import { recordMainAbortDiagnostics } from '../taskManager/operations/recordMainAbortDiagnostics.js';
import TaskManager, {
  Statuses,
  StopReasons,
  type StopReason,
} from '../taskManager/TaskManager.js';

export interface RunRevisionsCallbacks {
  execute: (task: TaskManager) => Promise<void>;
  /** Runs before each revision's operations start, once the replaced one's have stopped. */
  onBeforeStart: (definition: JobDefinition) => Promise<void>;
  onInterruptedUpdate: () => void;
}

const NON_UPDATABLE_STATUSES = new Set([
  'waiting-for-job-definition',
  'waiting-for-result',
]);

function isUpdatableFlowState(state: FlowState | undefined): boolean {
  return (
    !!state &&
    state.endTime === null &&
    !NON_UPDATABLE_STATUSES.has(state.status)
  );
}

/**
 * Drives one job across zero or more mid-job definition updates: runs a fresh
 * TaskManager per revision, refuses updates the job cannot take before stopping
 * active containers, keeps an accepted update in `FlowStore` until the running
 * revision has torn down, archives replaced opStates with a revision prefix,
 * and carries SSH keys and the original startTime across swaps.
 */
export class JobRevisionRunner {
  private readonly logStore = new TaskLogStore();
  private currentTask: TaskManager | undefined;
  private runningTask = false;

  constructor(
    private readonly job: string,
    private readonly store: FlowStore,
    private readonly provider: ContainerProvider,
    private readonly sshAccess: SshAccessManager,
    private readonly stoppingSignal: AbortSignal,
  ) {}

  /** Forwards a job-level stop (expiry, onchain stop, node quit) to the active TaskManager. */
  public stopActive(reason: StopReason): void {
    void this.currentTask?.stop(reason).catch(() => undefined);
  }

  /**
   * Initiates a mid-job definition update (`POST /job-definition`) with a
   * definition the route has already validated. Rejects synchronously before
   * stopping anything when the job cannot take an update, so the running
   * workload is left untouched.
   */
  public requestUpdate(
    nextDefinition: JobDefinition,
    onAccepted?: (message: string) => void,
  ): void {
    this.assertCanUpdate();
    this.assertSshKeysFit(nextDefinition);
    this.store.setPendingDefinition(this.job, nextDefinition);
    onAccepted?.(`Updating job ${this.job} with a new job definition`);
    void this.currentTask?.stop(StopReasons.UPDATE).catch(() => undefined);
  }

  /**
   * The definition a restarted sidecar takes the job up with: its current
   * flow's, once any update it had accepted but not yet applied is swapped in.
   */
  public async resumeDefinition(project: string): Promise<JobDefinition> {
    await this.completeInterruptedUpdate(project);
    return this.store.getFlow(this.job).jobDefinition;
  }

  /**
   * Swaps in an update the sidecar accepted but went before applying: stops
   * what is left of the replaced revision's operations, records those as
   * stopped for the update, and archives the revision as the run loop would
   * have. Does nothing when no update is pending.
   */
  private async completeInterruptedUpdate(project: string): Promise<void> {
    const nextDef = this.store.getPendingDefinition(this.job);
    if (!nextDef) return;

    await this.stopReplacedRevision(this.store.getFlow(this.job));
    this.archiveAndSwapFlow(project, nextDef);
  }

  public async run(
    project: string,
    host: string,
    initialDefinition: JobDefinition,
    callbacks: RunRevisionsCallbacks,
  ): Promise<void> {
    let currentDefinition = initialDefinition;

    while (!this.stoppingSignal.aborted) {
      const task = new TaskManager(
        this.provider,
        this.store,
        this.job,
        project,
        { host, logStore: this.logStore },
        currentDefinition,
      );
      this.currentTask = task;
      await callbacks.onBeforeStart(currentDefinition);
      this.runningTask = true;
      await callbacks.execute(task);
      this.runningTask = false;

      const nextDef = this.store.getPendingDefinition(this.job);
      if (!nextDef || this.stoppingSignal.aborted) {
        this.store.clearPendingDefinition(this.job);
        break;
      }

      this.archiveAndSwapFlow(project, nextDef);
      currentDefinition = nextDef;
    }

    // A real stop (expiry/stop/quit) during an update's teardown ends the flow
    // as that stop; one landing after the teardown, before the next revision
    // starts, leaves it 'updating' with no endTime: stamp a terminal state.
    if (
      this.stoppingSignal.aborted &&
      !this.store.getFlowState(this.job).endTime
    ) {
      callbacks.onInterruptedUpdate();
    }
  }

  private assertCanUpdate(): void {
    if (this.stoppingSignal.aborted) {
      throw new JobDefinitionUpdateError('Job is stopping', 409);
    }
    if (!this.runningTask || !this.currentTask) {
      throw new JobDefinitionUpdateError('Job is not running', 409);
    }
    if (this.store.getPendingDefinition(this.job)) {
      throw new JobDefinitionUpdateError(
        'A job definition update is already in progress',
        409,
      );
    }
    if (!isUpdatableFlowState(this.store.getFlowState(this.job))) {
      throw new JobDefinitionUpdateError(
        'Cannot update job definition in current state',
        409,
      );
    }
  }

  private assertSshKeysFit(nextDefinition: JobDefinition): void {
    try {
      this.sshAccess.checkRevisionKeys(this.job, nextDefinition);
    } catch (error) {
      if (!(error instanceof SshAccessError)) throw error;
      throw new JobDefinitionUpdateError(error.message, error.status);
    }
  }

  private async stopReplacedRevision(flow: Flow): Promise<void> {
    await Promise.all(
      flow.jobDefinition.ops
        .filter((op) => !outlivesRevision(op))
        .map((op) => this.provider.stopTaskManagerOperation(flow, op)),
    );

    const now = Date.now();
    flow.state.opStates.forEach((opState, index) => {
      if (opState.endTime) return;
      recordMainAbortDiagnostics(this.store, this.job, index, StopReasons.UPDATE);
      this.store.updateOpState(this.job, index, {
        status: Statuses.STOPPED,
        endTime: now,
      });
    });
  }

  private archiveAndSwapFlow(project: string, nextDef: JobDefinition): void {
    const currentFlow = this.store.getFlow(this.job);
    const sshKeys = this.sshAccess.keysForRevision(this.job, nextDef);
    const nextFlow = createInitialFlow(
      this.job,
      project,
      nextDef,
      nextDef.ops,
      'init',
      currentFlow.state.startTime,
    );
    this.store.archiveAndReplaceFlow(this.job, nextFlow, sshKeys);
  }
}
