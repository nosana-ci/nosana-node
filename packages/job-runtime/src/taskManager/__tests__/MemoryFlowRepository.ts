import type { Flow, FlowState, OpState } from '@nosana/sdk';

import type { FlowRepository } from '../ports/index.js';

/** An in-memory FlowRepository with the node repository's semantics, for tests. */
export class MemoryFlowRepository implements FlowRepository {
  private flows: Record<string, Flow> = {};

  getFlow(id: string): Flow {
    return this.flows[id];
  }

  setflow(id: string, flow: Flow): void {
    this.flows[id] = flow;
  }

  getFlowState(id: string): FlowState {
    return this.flows[id]?.state;
  }

  updateflowState(id: string, updatedFields: Partial<FlowState>): void {
    const state = this.flows[id]?.state;
    if (state) Object.assign(state, updatedFields);
  }

  updateflowStateSecret(id: string, updatedFields: { [key: string]: any }): void {
    const state = this.flows[id]?.state;
    if (state) state.secrets = { ...state.secrets, ...updatedFields };
  }

  getOpState(id: string, index: number): OpState | undefined {
    return this.flows[id]?.state?.opStates?.[index];
  }

  updateOpState(id: string, opIndex: number, updatedFields: Partial<OpState>): void {
    const opState = this.getOpState(id, opIndex);
    if (opState) Object.assign(opState, updatedFields);
  }

  updateOpStateLogs(id: string, opIndex: number, log: any): void {
    const opState = this.getOpState(id, opIndex);
    if (!opState) return;
    (opState.logs ??= []).push(log);
  }

  setOpStateDiagnosticsReason(
    id: string,
    opIndex: number,
    reason: Partial<OpState['diagnostics']['reason']>,
  ): void {
    const opState = this.getOpState(id, opIndex);
    if (!opState) return;
    opState.diagnostics.reason = { ...opState.diagnostics.reason, ...reason };
  }

  updateOpStateError(
    id: string,
    opIndex: number,
    error: { event: string; message: string; code?: number },
  ): void {
    const opState = this.getOpState(id, opIndex);
    if (!opState) return;
    (opState.errors ??= []).push(error);
  }

  displayLog(log: string): string {
    return log;
  }
}
