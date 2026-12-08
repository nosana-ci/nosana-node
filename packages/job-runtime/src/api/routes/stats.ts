import type { Response } from 'express';

import { parseInterval } from '../interval.js';
import { createEventSource } from '../eventsource.js';
import { JobRuntimeRequest, TaskStat } from '../types.js';

export function getJobStatsRoute(req: JobRuntimeRequest, res: Response) {
  const { jobId, deps } = req.jobRuntime!;

  const intervalParam = parseInterval(req, res);

  if (intervalParam === null) return;

  const task = deps.tasks.get(jobId);

  if (!task) {
    res.status(404).send('Invalid job address');
    return;
  }

  const start = req.query.start ? Number(req.query.start) : undefined;
  const end = req.query.end ? Number(req.query.end) : undefined;

  if (
    (start !== undefined && isNaN(start)) ||
    (end !== undefined && isNaN(end))
  ) {
    res.status(400).send('start and end must be valid timestamps (ms)');
    return;
  }

  const intervalMs = intervalParam * 1000;

  const result = task.queryStats(start, end, intervalMs);

  res.json(result);
}

export function getJobStatsStreamRoute(req: JobRuntimeRequest, res: Response) {
  const { jobId, deps } = req.jobRuntime!;

  const intervalParam = parseInterval(req, res);

  if (intervalParam === null) return;

  const task = deps.tasks.get(jobId);

  if (!task) {
    res.status(404).send('Invalid job address');
    return;
  }

  const { sendIfChanged, closeEventSource } = createEventSource<TaskStat[]>(
    req,
    res,
  );

  const intervalMs = intervalParam * 1000;
  let lastTimestamp = 0;

  let currentTask = task;

  const onFlowUpdated = ({ type }: { type: string }) => {
    if (type === 'status:end' || type === 'status:failed') {
      cleanup();
    }
  };

  currentTask.getEventsEmitter().on('flow:updated', onFlowUpdated);

  const statsInterval = setInterval(() => {
    if (deps.flows.getFlowState(jobId)?.endTime) {
      cleanup();
      return;
    }

    const activeTask = deps.tasks.get(jobId);
    if (activeTask && activeTask !== currentTask) {
      currentTask.getEventsEmitter().off('flow:updated', onFlowUpdated);
      currentTask = activeTask;
      currentTask.getEventsEmitter().on('flow:updated', onFlowUpdated);
    }

    const stats = currentTask.getLatestStatPerOp(lastTimestamp);
    if (stats.length > 0) {
      sendIfChanged(stats);
      lastTimestamp = Math.max(...stats.map((s) => s.timestamp));
    }
  }, intervalMs);

  const cleanup = () => {
    clearInterval(statsInterval);
    currentTask.getEventsEmitter().off('flow:updated', onFlowUpdated);
    closeEventSource();
  };

  req.on('close', cleanup);
}
