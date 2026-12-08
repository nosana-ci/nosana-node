import type {
  Flow,
  JobDefinition,
  OpState,
  OpStateError,
  FlowState,
} from '@nosana/kit';

import type { SshKeyGrant } from '../provider/sshSidecar.js';
import { reportFlowState, type ReportedFlowState } from './reportFlowState.js';

const MAX_LOGS = 24999;

/**
 * What a flow store keeps: the flows, SSH keys, onchain envelopes, and
 * definition updates waiting to be swapped in.
 */
export type FlowStoreData = {
  flows: { [key: string]: Flow };
  sshKeyGrants?: Record<string, SshKeyGrant[]>;
  /** One SSH host key (PKCS#8 PEM) per job, shared by all of its sidecars. */
  sshHostKeys?: Record<string, string>;
  /** Original onchain definition envelope, kept for receive logistics across updates. */
  envelopes?: Record<string, JobDefinition>;
  /**
   * A definition update accepted mid-job, kept until the running revision has
   * torn down and it is swapped in, so a sidecar that restarts in between
   * still applies it.
   */
  pendingDefinitions?: Record<string, JobDefinition>;
};

/** A synchronous JSON document store (lowdb's `LowSync`). */
export interface FlowStoreDb<D extends FlowStoreData> {
  data: D;
  write(): void;
}

/**
 * The flow records the task manager, the container provider and the job API
 * read and write: flow and operation state, and the job's SSH keys. Backed by
 * a synchronous document store; the node extends it with its own records, and
 * the job runtime sidecar keeps one of its own.
 */
export class FlowStore<D extends FlowStoreData = FlowStoreData> {
  constructor(protected readonly db: FlowStoreDb<D>) { }

  /** Writes the document to disk. */
  protected persist(): void {
    this.db.write();
  }

  public getSshKeyGrants(id: string) {
    return this.db.data.sshKeyGrants?.[id];
  }

  public setSshKeyGrants(
    id: string,
    keys: SshKeyGrant[],
  ): void {
    this.db.data.sshKeyGrants ??= {};
    this.db.data.sshKeyGrants[id] = keys.map((key) => ({ ...key }));
    this.persist();
  }

  public getSshHostKey(id: string): string | undefined {
    return this.db.data.sshHostKeys?.[id];
  }

  public setSshHostKey(id: string, privateKeyPem: string): void {
    this.db.data.sshHostKeys ??= {};
    this.db.data.sshHostKeys[id] = privateKeyPem;
    this.persist();
  }

  public getFlow(id: string): Flow {
    return this.db.data.flows[id];
  }

  public getFlows(): { [key: string]: Flow } {
    return this.db.data.flows;
  }

  public setflow(id: string, flow: Flow): void {
    this.db.data.flows[id] = flow;
    this.persist();
  }

  public deleteflow(id: string): void {
    delete this.db.data.flows[id];
    if (this.db.data.sshKeyGrants) delete this.db.data.sshKeyGrants[id];
    if (this.db.data.sshHostKeys) delete this.db.data.sshHostKeys[id];
    if (this.db.data.envelopes) delete this.db.data.envelopes[id];
    if (this.db.data.pendingDefinitions) delete this.db.data.pendingDefinitions[id];
    this.persist();
  }

  /**
   * The job's onchain definition envelope. A flow stored before envelopes were
   * kept has only its own definition, which is the envelope it ran from.
   */
  public getEnvelope(id: string): JobDefinition | undefined {
    return this.db.data.envelopes?.[id] ?? this.db.data.flows[id]?.jobDefinition;
  }

  public setEnvelope(id: string, envelope: JobDefinition): void {
    this.db.data.envelopes ??= {};
    this.db.data.envelopes[id] = envelope;
    this.persist();
  }

  public getPendingDefinition(id: string): JobDefinition | undefined {
    return this.db.data.pendingDefinitions?.[id];
  }

  public setPendingDefinition(id: string, definition: JobDefinition): void {
    this.db.data.pendingDefinitions ??= {};
    this.db.data.pendingDefinitions[id] = definition;
    this.persist();
  }

  public clearPendingDefinition(id: string): void {
    if (this.db.data.pendingDefinitions?.[id] === undefined) return;
    delete this.db.data.pendingDefinitions[id];
    this.persist();
  }

  /** All definitions this job has run (prior revisions plus the current flow). */
  public getJobDefinitions(id: string): JobDefinition[] {
    const flow = this.db.data.flows[id];
    if (!flow) return [];
    return [
      ...(flow.revisions ?? []).map((rev) => rev.jobDefinition),
      flow.jobDefinition,
    ];
  }

  /** The flow's state as its result reports it; see {@link reportFlowState}. */
  public getReportedFlowState(id: string): ReportedFlowState {
    return reportFlowState(this.db.data.flows[id]);
  }

  /**
   * Atomically archives the current revision, its definition (for end-of-job
   * cleanup) and its opStates (for the final result, with their original op
   * IDs), onto `nextFlow.revisions`; saves the SSH keys the job keeps for the
   * new revision; clears the pending definition `nextFlow` replaces; and
   * writes `nextFlow`.
   */
  public archiveAndReplaceFlow(
    id: string,
    nextFlow: Flow,
    sshKeys: SshKeyGrant[],
  ): void {
    const current = this.db.data.flows[id];
    this.db.data.sshKeyGrants ??= {};
    this.db.data.sshKeyGrants[id] = sshKeys.map((key) => ({ ...key }));
    if (this.db.data.pendingDefinitions) delete this.db.data.pendingDefinitions[id];

    this.db.data.flows[id] = {
      ...nextFlow,
      revisions: [
        ...(current.revisions ?? []),
        { jobDefinition: current.jobDefinition, opStates: current.state.opStates },
      ],
    };
    this.persist();
  }

  public addOpstate(id: string, opstate: OpState): void {
    const opStates = this.db.data.flows[id]?.state?.opStates;
    if (!opStates) return;

    opStates.push(opstate);
    this.persist();
  }

  public getFlowState(id: string): FlowState {
    return this.db.data.flows[id]?.state;
  }

  public updateflowState(id: string, updatedFields: Partial<FlowState>): void {
    const state = this.db.data.flows[id]?.state;
    if (!state) return;

    Object.assign(state, updatedFields);
    this.persist();
  }

  public updateflowStateSecret(
    id: string,
    updatedFields: { [key: string]: any },
  ): void {
    const state = this.db.data.flows[id]?.state;
    if (!state) return;

    state.secrets = { ...state.secrets, ...updatedFields };
    this.persist();
  }

  public getFlowSecret(id: string, key: string): any | undefined {
    const secrets = this.db.data.flows[id]?.state?.secrets ?? {};
    return secrets[key];
  }

  public updateflowStateError(
    id: string,
    {
      status,
      error,
    }: {
      status?: string;
      error: Error | unknown;
    },
  ): void {
    if (!this.db.data.flows[id]?.state)
      throw new Error('Failed to find flow state.');

    if (status) {
      this.db.data.flows[id].state.status = status;
    }

    if (!this.db.data.flows[id].state.errors) {
      this.db.data.flows[id].state.errors = [];
    }

    (this.db.data.flows[id].state.errors as any[]).push(
      error instanceof Error ? error.message : error,
    );

    this.persist();
  }

  /** Undefined once the flow is gone: container handlers outlive it. */
  private opStateFor(id: string, opIndex: number): OpState | undefined {
    return this.db.data.flows[id]?.state?.opStates?.[opIndex];
  }

  /** The diagnostics, filled in for an op state stored without them. */
  private diagnosticsFor(opState: OpState): OpState['diagnostics'] {
    const reason = opState.diagnostics?.reason ?? {
      hostShutDown: false,
      jobStopped: false,
      jobExpired: false,
    };

    opState.diagnostics = { ...opState.diagnostics, reason };
    return opState.diagnostics;
  }

  public getOpState(id: string, index: number): OpState | undefined {
    return this.opStateFor(id, index);
  }

  public updateOpState(
    id: string,
    opIndex: number,
    updatedFields: Partial<OpState>,
  ): void {
    const opState = this.opStateFor(id, opIndex);
    if (!opState) return;

    Object.assign(opState, updatedFields);
    this.persist();
  }

  public updateOpStateExitCode(
    id: string,
    opIndex: number,
    exitCode: number,
  ): void {
    const opState = this.opStateFor(id, opIndex);
    if (!opState) return;

    opState.exitCode = exitCode;
    this.persist();
  }

  public updateOpStateLogs(id: string, opIndex: number, log: any): void {
    const opState = this.opStateFor(id, opIndex);
    if (!opState) return;

    const logs = opState.logs;

    if (!logs) {
      opState.logs = [log];
    } else {
      // Trim if already at max capacity
      if (logs.length >= MAX_LOGS) {
        logs.shift(); // Remove the oldest log
      }
      logs.push(log);
    }

    this.persist();
  }

  public setOpStateDiagnosticsReason(
    id: string,
    opIndex: number,
    reason: Partial<OpState['diagnostics']['reason']>,
  ): void {
    const opState = this.opStateFor(id, opIndex);
    if (!opState) return;

    const diagnostics = this.diagnosticsFor(opState);

    diagnostics.reason = { ...diagnostics.reason, ...reason };
    this.persist();
  }

  public setOpStateDiagnosticsState(
    id: string,
    opIndex: number,
    state: OpState['diagnostics']['state'],
  ): void {
    const opState = this.opStateFor(id, opIndex);
    if (!opState) return;

    this.diagnosticsFor(opState).state = state;
    this.persist();
  }

  public updateOpStateError(
    id: string,
    opIndex: number,
    error: OpStateError,
  ): void {
    const opState = this.opStateFor(id, opIndex);
    if (!opState) return;

    opState.errors ??= [];
    opState.errors.push(error);
    this.persist();
  }

  public displayLog(log: string) {
    return log;
  }

  public getFlowOperationName(id: string, index: number): string {
    if (this.db.data.flows[id]) {
      return this.db.data.flows[id].jobDefinition.ops[index].id;
    }

    return 'null';
  }
}
