import type { Flow, FlowState } from '@nosana/sdk';

import type { FlowReader } from '../types.js';
import type { RuntimeStatus } from './RuntimeTaskView.js';

/**
 * The job's flow as far as the container runtime can tell. The node keeps the
 * real flow record; the runtime routes only read `state.status` (the SSH
 * routes refuse a job whose status is final), so that is all this fills in:
 * `init` before any job container was seen, `running` from then on. It is
 * never final: the sidecar lives as long as the job, and the node stops it
 * when the job ends (see {@link RuntimeStatus}).
 */
export class RuntimeFlowStore implements FlowReader {
  private readonly startTime = Date.now();

  constructor(
    private readonly jobId: string,
    private readonly status: () => RuntimeStatus,
  ) {}

  getFlowState(id: string): FlowState | undefined {
    if (id !== this.jobId) return undefined;
    return {
      status: this.status(),
      startTime: this.startTime,
      endTime: null,
      opStates: [],
    };
  }

  getFlow(id: string): Flow | undefined {
    const state = this.getFlowState(id);
    if (!state) return undefined;
    return { id, project: '', jobDefinition: {}, state } as unknown as Flow;
  }
}
