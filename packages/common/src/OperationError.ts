/** How an orchestrator classifies a failed operation step. */
export type OperationErrorEvent =
  | 'image-pull-error'
  | 'resource-error'
  | 'container-runtime-error';

/**
 * An error the container orchestrator classified. The task manager reports
 * the event type with the failure; an unclassified error is reported as a
 * plain operation error.
 */
export class OperationError extends Error {
  constructor(
    public readonly cause: Error,
    public readonly eventType: OperationErrorEvent,
  ) {
    super(cause.message);
    this.name = 'OperationError';
    this.stack = cause.stack;
  }

  /** Classifies a thrown value when it is an Error; anything else passes through. */
  static wrap(cause: unknown, eventType: OperationErrorEvent): unknown {
    return cause instanceof Error ? new OperationError(cause, eventType) : cause;
  }
}
