import { Response } from 'express';

import { JobRuntimeRequest } from '../types.js';

export function getJobResultsRoute(req: JobRuntimeRequest, res: Response) {
  const { jobId, deps } = req.jobRuntime!;

  const flowState = deps.flows.getFlowState(jobId);

  if (!flowState) {
    return res.status(400).send('invalid job id');
  }

  if (flowState.status !== 'waiting-for-result') {
    return res.status(400).send('cannot get job result at this time');
  }

  deps.events.emit('job-result', { id: jobId });

  res.status(200).send(JSON.stringify(flowState));
}

export function getJobDefinitionRoute(req: JobRuntimeRequest, res: Response) {
  const { jobId, deps } = req.jobRuntime!;

  const flow = deps.flows.getFlow(jobId);

  if (!flow) {
    return res.status(400).send('invalid job id');
  }

  if (flow.state.status === 'waiting-for-job-definition') {
    return res
      .status(400)
      .send(
        'The job definition has not yet been set. Please set the job definition and try again.',
      );
  }

  res.status(200).send(JSON.stringify(flow.jobDefinition));
}

export function postServiceStopRoute(req: JobRuntimeRequest, res: Response) {
  const { jobId, deps } = req.jobRuntime!;

  try {
    deps.events.emit('stop-job', jobId);
    res.status(200).send('job stopped successfully');
  } catch (error) {
    res.status(500).send('Error occured while stopping job');
  }
}

export function getServiceUrlRoute(req: JobRuntimeRequest, res: Response) {
  const { jobId, deps } = req.jobRuntime!;

  try {
    const flow = deps.flows.getFlow(jobId);
    const secrets = flow?.state.secrets;

    if (secrets && secrets[jobId]) {
      res.status(200).json({
        urls: secrets[jobId],
        status: deps.serviceStatus?.(jobId) ?? 'UNKNOWN',
      });
      return;
    }

    res.status(400).send('No exposed url for job id');
  } catch (error) {
    res.status(500).send('Error occured getting url');
  }
}
