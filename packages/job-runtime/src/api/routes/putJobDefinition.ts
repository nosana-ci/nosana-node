import { Response } from 'express';
import type { JobDefinition } from '@nosana/kit';

import { checkJobDefinition } from '../../runtime/validateDefinition.js';
import { JobRuntimeRequest } from '../types.js';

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

export async function putJobDefinitionRoute(
  req: JobRuntimeRequest<Record<string, string>, JobDefinition>,
  res: Response,
) {
  if (!req.jobRuntime) {
    return res.status(500).json({ error: 'Job runtime context missing' });
  }
  const { deps } = req.jobRuntime;

  if (!deps.updateJobDefinition) {
    return res
      .status(501)
      .json({ error: 'Job definition updates are not supported' });
  }

  const checked = checkJobDefinition(req.body, {
    teeRuntime: deps.teeRuntime,
  });
  if (!checked.ok) {
    return res.status(400).json({
      error: 'Invalid job definition',
      details: checked.error,
    });
  }

  try {
    await deps.updateJobDefinition(checked.definition);
    return res
      .status(202)
      .json({ message: 'Job definition update initiated' });
  } catch (error) {
    if (error instanceof JobDefinitionUpdateError) {
      return res.status(error.status).json({
        error: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
    }
    return res
      .status(500)
      .json({ error: 'Failed to update job definition' });
  }
}
