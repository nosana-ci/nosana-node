import { Response } from 'express';
import type { FlowState, OpState } from '@nosana/kit';

import { createEventSource, EventSource } from '../eventsource.js';
import { FlowReader, JobRuntimeRequest, TaskSource, TaskView } from '../types.js';

type TaskStatus = Record<string, string | null>;
type RedactedFlowState = Omit<OpState, 'logs' | 'providerId'>;
type RedactedFlowStateRevision = { opStates: RedactedFlowState[] };
type FlowStateWithRevisions = FlowState & {
  revisions?: Array<{ opStates: OpState[] }>;
};

type RedactedFlowStateWithOpStates = Omit<FlowState, 'opStates'> & {
  opStates: RedactedFlowState[];
  revisions?: RedactedFlowStateRevision[];
};

type TaskResponse = {
  all: TaskStatus | null;
  currentGroup: string | undefined;
  currentGroupStatus: TaskStatus | null;
};

export type JobInfoResponse = RedactedFlowStateWithOpStates & {
  operations: TaskResponse | null;
};

function redactOpState({
  logs,
  providerId,
  ...opState
}: OpState): RedactedFlowState {
  void logs;
  void providerId;
  return opState;
}

export function buildInfoObject(
  flowState: FlowState,
  task: TaskView | undefined,
): JobInfoResponse {
  const { opStates, revisions, ...flowStateWithoutOpStates } =
    flowState as FlowStateWithRevisions;

  return {
    ...flowStateWithoutOpStates,
    errors: flowState.errors ?? [],
    opStates: opStates.map(redactOpState),
    ...(revisions
      ? {
          revisions: revisions.map((revision) => ({
            opStates: revision.opStates.map(redactOpState),
          })),
        }
      : {}),
    operations: task
      ? {
          all: task.getOperationsStatus(),
          currentGroup: task.getCurrentGroup(),
          currentGroupStatus: task.getCurrentGroupStatus(),
        }
      : null,
  };
}

const INTERVAL_MS = 1000;

export function pollActiveJob(
  flows: FlowReader,
  tasks: TaskSource,
  jobId: string,
  sendIfChanged: EventSource<JobInfoResponse>['sendIfChanged'],
  closeEventSource: EventSource<JobInfoResponse>['closeEventSource'],
) {
  let debounceTimer: NodeJS.Timeout | null = null;

  const stopPolling = () => {
    if (debounceTimer) clearInterval(debounceTimer);
    closeEventSource();
  };

  const initialFlowState = flows.getFlowState(jobId);
  const initialTask = tasks.get(jobId);

  if (!initialFlowState) {
    stopPolling();
    return {
      stopPolling,
    };
  }

  sendIfChanged(buildInfoObject(initialFlowState, initialTask));

  if (initialFlowState.endTime) {
    stopPolling();
    return {
      stopPolling,
    };
  }

  debounceTimer = setInterval(() => {
    const flowState = flows.getFlowState(jobId);
    const task = tasks.get(jobId);

    if (!flowState) {
      stopPolling();
      return;
    }

    sendIfChanged(buildInfoObject(flowState, task));

    if (flowState.endTime) {
      stopPolling();
      return;
    }
  }, INTERVAL_MS);

  return {
    stopPolling,
  };
}

export function getJobInfoRoute(req: JobRuntimeRequest, res: Response) {
  const { jobId, deps } = req.jobRuntime!;

  const flowState = deps.flows.getFlowState(jobId);

  if (!flowState) {
    return res.status(404).send('Failed to find job for provided job id.');
  }

  const { sendIfChanged, closeEventSource } =
    createEventSource<JobInfoResponse>(req, res);

  const { stopPolling } = pollActiveJob(
    deps.flows,
    deps.tasks,
    jobId,
    sendIfChanged,
    closeEventSource,
  );

  req.on('close', stopPolling);
  req.on('error', stopPolling);
  res.on('error', stopPolling);
  res.on('finish', stopPolling);
}
