import { Response } from 'express';
import type { FlowState, OpState } from '@nosana/kit';

import {
  reportFlowState,
  type ReportedFlowState,
} from '../../store/reportFlowState.js';
import { createEventSource, EventSource } from '../eventsource.js';
import { FlowReader, JobRuntimeRequest, TaskSource, TaskView } from '../types.js';

type TaskStatus = Record<string, string | null>;
type RedactedFlowState = Omit<OpState, 'logs' | 'providerId'>;
type RedactedFlowStateRevision = { opStates: RedactedFlowState[] };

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
  flowState: ReportedFlowState,
  task: TaskView | undefined,
): JobInfoResponse {
  const { opStates, revisions, ...flowStateWithoutOpStates } = flowState;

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

  const initialFlow = flows.getFlow(jobId);
  const initialTask = tasks.get(jobId);

  if (!initialFlow) {
    stopPolling();
    return {
      stopPolling,
    };
  }

  sendIfChanged(buildInfoObject(reportFlowState(initialFlow), initialTask));

  if (initialFlow.state.endTime) {
    stopPolling();
    return {
      stopPolling,
    };
  }

  debounceTimer = setInterval(() => {
    const flow = flows.getFlow(jobId);
    const task = tasks.get(jobId);

    if (!flow) {
      stopPolling();
      return;
    }

    sendIfChanged(buildInfoObject(reportFlowState(flow), task));

    if (flow.state.endTime) {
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
