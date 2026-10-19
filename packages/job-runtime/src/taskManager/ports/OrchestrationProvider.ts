import type EventEmitter from 'events';
import type { Flow, Operation, OperationType } from '@nosana/sdk';
import type { OperationError } from '@nosana/common';

/**
 * What the task manager asks of whoever runs its operations. The node's
 * Provider satisfies it; the task manager never sees containers, images or
 * the chain behind it.
 */
/** Payload of the `healthcheck:startup:success` event an operation's emitter
 * carries once an exposed port answers. */
export type HealthcheckPayload = {
  id: string;
  flowId: string;
  port: number | string;
  service?: string;
};

export interface OrchestrationProvider {
  /**
   * Runs one operation, reporting through `emitter`. An `error` event carries
   * the failure; an {@link OperationError} from `@nosana/common` when the
   * orchestrator classified it.
   */
  runTaskManagerOperation(
    flow: Flow,
    op: Operation<OperationType>,
    controller: AbortController,
    emitter: EventEmitter,
  ): Promise<void>;
  stopTaskManagerOperation(
    flow: Flow,
    op: Operation<OperationType>,
    emitter?: EventEmitter,
  ): Promise<void>;

  /** Best effort, per job: a failure is reported and the job runs on. */
  startJobRuntimeSidecar(flow: Flow): Promise<void>;
  stopJobRuntimeSidecar(flowId: string): Promise<void>;
}
