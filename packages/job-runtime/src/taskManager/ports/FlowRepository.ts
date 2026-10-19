import type { Flow, FlowState, OpState } from '@nosana/sdk';

/**
 * The persistence the task manager depends on: flow and operation state,
 * nothing else. The node satisfies it with its NodeRepository; a runtime
 * without a node can satisfy it with any store of this shape.
 */
export interface FlowRepository {
  getFlow(id: string): Flow;
  setflow(id: string, flow: Flow): void;
  getFlowState(id: string): FlowState;
  updateflowState(id: string, updatedFields: Partial<FlowState>): void;
  updateflowStateSecret(
    id: string,
    updatedFields: { [key: string]: any },
  ): void;

  /** Undefined once the flow is gone: container handlers outlive it. */
  getOpState(id: string, index: number): OpState | undefined;
  updateOpState(
    id: string,
    opIndex: number,
    updatedFields: Partial<OpState>,
  ): void;
  updateOpStateLogs(id: string, opIndex: number, log: any): void;
  setOpStateDiagnosticsReason(
    id: string,
    opIndex: number,
    reason: Partial<OpState['diagnostics']['reason']>,
  ): void;
  updateOpStateError(
    id: string,
    opIndex: number,
    error: { event: string; message: string; code?: number },
  ): void;

  displayLog(log: string): string;
}
