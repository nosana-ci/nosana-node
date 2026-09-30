import { Response } from 'express';

import { JobApiRequest } from '../types.js';

/**
 * Returns all operation statuses for the job.
 */
export function getOperationsStatusHandler(req: JobApiRequest, res: Response) {
  const { jobId, deps } = req.jobApi!;
  const task = deps.tasks.get(jobId);

  if (!task) {
    return res.status(400).send('invalid job id');
  }

  return res.status(200).json(task.getOperationsStatus());
}

/**
 * Returns the status of a specific operation.
 */
export function getOperationStatusHandler(
  req: JobApiRequest<{ opId: string }>,
  res: Response,
) {
  const { jobId, deps } = req.jobApi!;
  const { opId } = req.params;
  const task = deps.tasks.get(jobId);

  if (!task) {
    return res.status(400).send('invalid job id');
  }

  const operation = task.getOperationStatus(opId);

  if (!operation) {
    return res.status(404).send('operation not found');
  }

  return res.status(200).json(operation);
}

/**
 * Returns the status of all operations in the current group.
 */
export function getCurrentGroupStatusHandler(
  req: JobApiRequest,
  res: Response,
) {
  const { jobId, deps } = req.jobApi!;
  const task = deps.tasks.get(jobId);

  if (!task) {
    return res.status(400).send('invalid job id');
  }

  return res.status(200).json(task.getCurrentGroupStatus());
}

/**
 * Returns the status of all operations in a specified group.
 */
export function getGroupStatusHandler(
  req: JobApiRequest<{ group: string }>,
  res: Response,
) {
  const { jobId, deps } = req.jobApi!;
  const { group } = req.params;
  const task = deps.tasks.get(jobId);

  if (!task) {
    return res.status(400).send('invalid job id');
  }

  const groupStatus = task.getGroupStatus(group);

  if (!groupStatus) {
    return res.status(404).send('group not found');
  }

  return res.status(200).json(groupStatus);
}

export async function restartOperationHandler(
  req: JobApiRequest<{ opId: string; group: string }>,
  res: Response,
) {
  const { jobId, deps } = req.jobApi!;
  const { opId, group } = req.params;
  const task = deps.tasks.get(jobId);

  if (!task) {
    return res.status(400).send('invalid job id');
  }

  try {
    await task.restartTaskManagerOperation(group, opId);
    return res.status(202).json({ message: 'Operation restart initiated' });
  } catch (error: any) {
    return res
      .status(500)
      .json({ error: `Failed to restart operation: ${error.message}` });
  }
}

export async function restartGroupOperationHandler(
  req: JobApiRequest<{ group: string }>,
  res: Response,
) {
  const { jobId, deps } = req.jobApi!;
  const { group } = req.params;
  const task = deps.tasks.get(jobId);

  if (!task) {
    return res.status(400).send('invalid job id');
  }

  try {
    await task.restartTaskManagerGroupOperations(group);
    return res.status(202).json({ message: 'Group Operation restart initiated' });
  } catch (error) {
    return res
      .status(500)
      .json({ error: 'Failed to restart group operations' });
  }
}

export async function stopOperationHandler(
  req: JobApiRequest<{ opId: string; group: string }>,
  res: Response,
) {
  const { jobId, deps } = req.jobApi!;
  const { opId, group } = req.params;
  const task = deps.tasks.get(jobId);

  if (!task) {
    return res.status(400).send('invalid job id');
  }

  try {
    await task.stopTaskManagerOperation(group, opId);
    return res.status(200).json({ message: 'Operation Stopped' });
  } catch (error: any) {
    return res
      .status(500)
      .json({ error: `Failed to Stop operation: ${error.message}` });
  }
}

export async function stopGroupOperationHandler(
  req: JobApiRequest<{ group: string }>,
  res: Response,
) {
  const { jobId, deps } = req.jobApi!;
  const { group } = req.params;
  const task = deps.tasks.get(jobId);

  if (!task) {
    return res.status(400).send('invalid job id');
  }

  try {
    await task.stopTaskManagerGroupOperations(group);
    return res.status(200).json({ message: 'Group Operation Stopped' });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to stop group operations' });
  }
}
