import type { Flow, FlowState } from '@nosana/kit';

/**
 * Reports a flow's state as the job publishes it, in its result and on
 * `/info`: with, under `revisions`, the op states of each revision a mid-job
 * definition update replaced, oldest first. Only their op states: a replaced
 * revision's definition stays in the flow, off the published result. A flow
 * never updated reports its state as it is stored.
 */
export function reportFlowState(flow: Flow): FlowState {
  if (!flow.revisions?.length) return flow.state;

  return {
    ...flow.state,
    // The store archives every replaced revision with its op states; the
    // flow's type leaves them optional.
    revisions: flow.revisions.map(({ opStates }) => ({
      opStates: opStates ?? [],
    })),
  };
}
