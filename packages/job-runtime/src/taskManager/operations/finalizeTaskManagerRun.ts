import type { Flow, Operation, OperationType } from '@nosana/kit';

import { outlivesRevision } from '../helpers/outlivesRevision.js';
import type TaskManager from '../TaskManager.js';
import { Statuses, StopReasons } from '../TaskManager.js';
import { resolveStopReason } from './overtakeUpdateStop.js';
import { waitForStayAlive } from './stayAlive.js';

/**
 * Finishes a TaskManager run after all planned groups have completed: keeps
 * `stay_alive` jobs parked until aborted, then records the final flow state.
 */
export async function completeTaskManagerRun(this: TaskManager): Promise<void> {
  await waitForStayAlive.call(this);
  finalizeTaskManagerState.call(this);
}

/**
 * Records the outcome of a finished TaskManager run. A stop for a mid-job
 * definition update leaves `endTime` unset and emits `status:updating` so live
 * streams stay open and crash-recovery does not treat the job as ended.
 */
export function finalizeTaskManagerState(this: TaskManager): void {
  const reason = resolveStopReason.call(this, this.mainAbortController.signal.reason);
  if (reason === StopReasons.UPDATE) {
    this.status = 'updating';
    this.repository.updateflowState(this.job, {
      status: this.status,
      secrets: {},
    });
    this.events.emit('flow:updated', {
      jobId: this.job,
      type: 'status:updating',
    });
    return;
  }

  // The final status only reflects the workload outcome: 'failed' if any
  // operation failed, 'success' otherwise. How the job ended (stopped,
  // expired) is tracked in the op statuses/diagnostics, so
  // ops that were merely stopped don't fail the job.
  const hasFailedOp = this.repository
    .getFlowState(this.job)
    .opStates.some((opState) => opState.status === Statuses.FAILED);

  this.status = hasFailedOp ? Statuses.FAILED : Statuses.SUCCESS;

  this.repository.updateflowState(this.job, {
    status: this.status,
    endTime: Date.now(),
    secrets: {},
  });
  this.events.emit('flow:updated', {
    jobId: this.job,
    type: 'status:end',
  });
}

/**
 * Tears down operations at the end of a TaskManager run. When stopping for a
 * mid-job definition update, job volumes are left intact for reuse until the
 * job finishes.
 */
export async function cleanupTaskManagerOperations(
  this: TaskManager,
  flow: Flow,
): Promise<void> {
  const updating =
    resolveStopReason.call(this, this.mainAbortController.signal.reason) ===
    StopReasons.UPDATE;
  const closingOperationPromises: Promise<void>[] = [];

  for (const op of this.opMap.values() as Iterable<Operation<OperationType>>) {
    if (updating && outlivesRevision(op)) continue;
    closingOperationPromises.push(
      this.provider.stopTaskManagerOperation(flow, op),
    );
  }

  await Promise.all(closingOperationPromises);
}
