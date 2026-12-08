import type { FlowRepository } from '../ports/index.js';
import { StopReasons, type StopReason } from '../stopReasons.js';

/**
 * Records operation-level abort diagnostics when the flow stops.
 */
export function recordMainAbortDiagnostics(
  repository: FlowRepository,
  job: string,
  index: number,
  reason: StopReason,
): void {
  if (reason === StopReasons.UPDATE) {
    repository.setOpStateDiagnosticsReason(job, index, {
      reason: 'Operation stopped due to job definition update',
    });
    return;
  }

  if (
    reason !== StopReasons.EXPIRED &&
    reason !== StopReasons.STOPPED &&
    reason !== StopReasons.QUIT
  ) {
    return;
  }

  repository.setOpStateDiagnosticsReason(job, index, {
    ...(reason === StopReasons.EXPIRED ? { jobExpired: true } : {}),
    ...(reason === StopReasons.STOPPED ? { jobStopped: true } : {}),
    ...(reason === StopReasons.QUIT ? { hostShutDown: true } : {}),
    reason: `Operation stopped due to flow ${reason}`,
  });
}
