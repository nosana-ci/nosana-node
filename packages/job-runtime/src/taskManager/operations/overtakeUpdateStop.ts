import type TaskManager from '../TaskManager.js';
import { StopReasons, type StopReason } from '../stopReasons.js';
import { recordMainAbortDiagnostics } from './recordMainAbortDiagnostics.js';

/** The lock a flow-wide stop holds, valued with the reason the flow stops for. */
export function stopLockKey(job: string): string {
  return `stop:${job}`;
}

/**
 * Lets a real stop (expiry, a stop onchain, the node quitting) overtake a stop
 * for a mid-job definition update that is still tearing the revision down, so
 * the job ends as that stop says rather than as an update. The abort signal
 * keeps the update as its reason, so the stop lock takes the real one (read
 * through {@link resolveStopReason}), and the operations not yet ended are
 * recorded as stopped for it. Any other stop while one is under way changes
 * nothing: a flow-wide stop runs once.
 */
export function overtakeUpdateStop(this: TaskManager, reason: StopReason): void {
  const lockKey = stopLockKey(this.job);
  if (reason === StopReasons.UPDATE) return;
  if (this.lockedOperations.get(lockKey) !== StopReasons.UPDATE) return;

  this.lockedOperations.set(lockKey, reason);
  for (const opId of this.opMap.keys()) {
    const index = this.getOpStateIndex(opId);
    if (this.repository.getOpState(this.job, index)?.endTime) continue;
    recordMainAbortDiagnostics(this.repository, this.job, index, reason);
  }
}

/** The reason the flow stops for: an update's, unless a real stop overtook it. */
export function resolveStopReason(
  this: TaskManager,
  reason: StopReason,
): StopReason {
  if (reason !== StopReasons.UPDATE) return reason;
  const lockReason = this.lockedOperations.get(stopLockKey(this.job));
  return (lockReason as StopReason | undefined) ?? reason;
}
