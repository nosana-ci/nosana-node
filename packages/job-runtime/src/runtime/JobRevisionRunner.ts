import type { FlowState, JobDefinition } from '@nosana/kit';

import { JobDefinitionUpdateError } from '../api/routes/postJobDefinition.js';
import type { ContainerProvider } from '../provider/ContainerProvider.js';
import { extractSshPublicKeys } from '../provider/sshSidecar.js';
import type { FlowStore } from '../store/FlowStore.js';
import { createInitialFlow } from '../taskManager/helpers/createInitialFlow.js';
import { TaskLogStore } from '../taskManager/loggers/TaskLogStore.js';
import TaskManager, {
  StopReasons,
  type StopReason,
} from '../taskManager/TaskManager.js';
import { checkJobDefinition } from './validateDefinition.js';

export interface RunRevisionsCallbacks {
  execute: (task: TaskManager) => Promise<void>;
  onBeforeStart: () => void;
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

/** Returns the persisted onchain envelope when present, else the flow's definition. */
export function resolveStoredEnvelope(
  store: FlowStore,
  job: string,
  fallback: JobDefinition,
): JobDefinition {
  return store.getEnvelope(job) ?? fallback;
}

/**
 * Drives one job across zero or more mid-job definition updates: runs a fresh
 * TaskManager per revision, validates incoming updates before stopping active
 * containers, archives replaced opStates with a revision prefix, and preserves
 * SSH keys and original startTime across swaps.
 */
export class JobRevisionRunner {
  private readonly logStore = new TaskLogStore();
  private currentTask: TaskManager | undefined;
  private runningTask = false;
  private pendingUpdate: JobDefinition | undefined;

  constructor(
    private readonly job: string,
    private readonly store: FlowStore,
    private readonly provider: ContainerProvider,
    private readonly stoppingSignal: AbortSignal,
    private readonly teeRuntime?: string,
  ) {}

  /** Forwards a job-level stop (expiry, onchain stop, node quit) to the active TaskManager. */
  public stopActive(reason: StopReason): void {
    void this.currentTask?.stop(reason).catch(() => undefined);
  }

  /**
   * Validates and initiates a mid-job definition update (`POST /job-definition`).
   * Rejects synchronously before stopping anything so an invalid payload leaves
   * the running workload untouched.
   */
  public requestUpdate(
    nextDefinition: JobDefinition,
    onAccepted?: (message: string) => void,
  ): void {
    this.assertCanUpdate();

    const checked = checkJobDefinition(nextDefinition, {
      teeRuntime: this.teeRuntime,
    });
    if (!checked.ok) {
      throw new JobDefinitionUpdateError(
        'Invalid job definition',
        400,
        checked.error,
      );
    }

    this.pendingUpdate = checked.definition;
    onAccepted?.(`Updating job ${this.job} with a new job definition`);
    void this.currentTask?.stop(StopReasons.UPDATE).catch(() => undefined);
  }

  public async run(
    project: string,
    host: string,
    initialDefinition: JobDefinition,
    callbacks: RunRevisionsCallbacks,
  ): Promise<void> {
    let currentDefinition: JobDefinition | undefined = initialDefinition;

    while (currentDefinition && !this.stoppingSignal.aborted) {
      const task = new TaskManager(
        this.provider,
        this.store,
        this.job,
        project,
        { host, logStore: this.logStore },
        currentDefinition,
      );
      this.currentTask = task;
      callbacks.onBeforeStart();
      this.runningTask = true;
      await callbacks.execute(task);
      this.runningTask = false;

      if (!this.pendingUpdate || this.stoppingSignal.aborted) {
        this.pendingUpdate = undefined;
        break;
      }

      const nextDef = this.pendingUpdate;
      this.pendingUpdate = undefined;
      this.archiveAndSwapFlow(project, nextDef);
      currentDefinition = nextDef;
    }

    // A real stop (expiry/stop/quit) that interrupted an update teardown leaves
    // the flow in 'updating' with no endTime; stamp a terminal state before finish().
    if (
      this.stoppingSignal.aborted &&
      !this.store.getFlowState(this.job)?.endTime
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
    if (this.pendingUpdate) {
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

  private archiveAndSwapFlow(project: string, nextDef: JobDefinition): void {
    const currentFlow = this.store.getFlow(this.job);
    const originalStartTime = currentFlow?.state?.startTime ?? Date.now();
    // Snapshot initial SSH keys before replacing jobDefinition so SSH access
    // remains unchanged regardless of the updated definition.
    const initialSshGrants =
      this.store.getSshKeyGrants(this.job) === undefined && currentFlow
        ? extractSshPublicKeys(currentFlow.jobDefinition).map(
            (sshPublicKey) => ({ sshPublicKey }),
          )
        : undefined;
    const nextFlow = createInitialFlow(
      this.job,
      project,
      nextDef,
      nextDef.ops,
      'init',
      originalStartTime,
    );
    this.store.archiveAndReplaceFlow(this.job, nextFlow, initialSshGrants);
  }
}
