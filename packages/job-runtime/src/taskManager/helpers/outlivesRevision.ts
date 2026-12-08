import type { Operation, OperationType } from '@nosana/kit';

/**
 * Whether an operation's resources stay up when a mid-job definition update
 * replaces its revision: job volumes are reused by the next revision and
 * removed only once the job ends.
 */
export function outlivesRevision(op: Operation<OperationType>): boolean {
  return op.type === 'container/create-volume';
}
