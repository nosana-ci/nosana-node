import type { Flow, FlowState, OpState } from '@nosana/kit';

/**
 * A flow state as the job reports it, in its result and on `/info`: with,
 * under `revisions`, the op states of each revision a mid-job definition
 * update replaced, oldest first. `@nosana/kit`'s `FlowState` (2.26.2) has no
 * `revisions` yet.
 */
export type ReportedFlowState = FlowState & {
  revisions?: Array<{ opStates: OpState[] }>;
};

/**
 * Reports a flow's state with its replaced revisions' op states. Only their op
 * states: a replaced revision's definition stays in the flow, off the
 * published result. A flow never updated reports its state as it is stored.
 */
export function reportFlowState(flow: Flow): ReportedFlowState {
  if (!flow.revisions?.length) return flow.state;

  return {
    ...flow.state,
    revisions: flow.revisions.map(({ opStates }) => ({ opStates })),
  };
}
