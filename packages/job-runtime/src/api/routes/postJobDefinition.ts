import { Response } from 'express';
import type { JobDefinition } from '@nosana/kit';

import { checkJobDefinition } from '../../runtime/validateDefinition.js';
import { JobRuntimeDeps, JobRuntimeRequest } from '../types.js';

export class JobDefinitionUpdateError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'JobDefinitionUpdateError';
  }
}

function respondWithUpdateError(res: Response, error: unknown) {
  if (error instanceof JobDefinitionUpdateError) {
    return res.status(error.status).json({
      error: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    });
  }
  return res.status(500).json({ error: 'Failed to update job definition' });
}

function tryDeliverInitialDefinition(
  jobId: string,
  deps: JobRuntimeDeps,
  definition: JobDefinition,
  res: Response,
): boolean {
  const flowState = deps.flows.getFlowState(jobId);
  if (
    flowState?.status !== 'waiting-for-job-definition' ||
    flowState.endTime !== null
  ) {
    return false;
  }

  const delivered = deps.events.emit('job-definition', {
    jobDefinition: definition,
    id: jobId,
  });
  if (!delivered) {
    res
      .status(409)
      .json({ error: 'Job is not accepting an initial job definition' });
    return true;
  }

  res.status(202).json({ message: 'Job definition received' });
  return true;
}

export async function postJobDefinitionRoute(
  req: JobRuntimeRequest<Record<string, string>, JobDefinition>,
  res: Response,
) {
  if (!req.jobRuntime) {
    return res.status(500).json({ error: 'Job runtime context missing' });
  }
  const { jobId, deps } = req.jobRuntime;

  const checked = checkJobDefinition(req.body, {
    teeRuntime: deps.teeRuntime,
  });
  if (!checked.ok) {
    return res.status(400).json({
      error: 'Invalid job definition',
      details: checked.error,
    });
  }

  if (tryDeliverInitialDefinition(jobId, deps, checked.definition, res)) {
    return;
  }

  if (!deps.updateJobDefinition) {
    return res
      .status(501)
      .json({ error: 'Job definition updates are not supported' });
  }

  try {
    await deps.updateJobDefinition(checked.definition);
    return res
      .status(202)
      .json({ message: 'Job definition update initiated' });
  } catch (error) {
    return respondWithUpdateError(res, error);
  }
}
