import type { Response } from 'express';

import type { JobRuntimeRequest, JobVolumesPort } from '../types.js';

class VolumeRouteError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

function errorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 600
    ? status
    : undefined;
}

/**
 * The job owner's signature has already been checked by the router's middleware;
 * this maps volume requests onto an active flow and onto HTTP status codes.
 */
async function handleVolumeRequest(
  req: JobRuntimeRequest,
  res: Response,
  action: (
    volumes: JobVolumesPort,
  ) => Promise<{ status?: number; body: Record<string, unknown> }>,
) {
  if (!req.jobRuntime) {
    res.status(500).json({ error: 'Job runtime context missing' });
    return;
  }
  const { jobId, deps } = req.jobRuntime;
  try {
    const flow = deps.flows.getFlow(jobId);
    if (!flow || ['success', 'failed', 'stopped'].includes(flow.state?.status)) {
      throw new VolumeRouteError('Could not find active job', 404);
    }
    if (!deps.volumes) {
      throw new VolumeRouteError('Dynamic volume provider is not available', 503);
    }
    const result = await action(deps.volumes);
    res
      .status(result.status ?? 200)
      .json({ job: jobId, volumesRoot: deps.volumes.volumesRoot, ...result.body });
  } catch (error) {
    const status = errorStatus(error);
    res.status(status ?? 502).json({
      error:
        status !== undefined && error instanceof Error
          ? error.message
          : 'Could not apply volume change on the node',
    });
  }
}

export function getVolumesRoute(req: JobRuntimeRequest, res: Response) {
  return handleVolumeRequest(req, res, async (volumes) => ({
    body: { volumes: await volumes.list() },
  }));
}

export function postVolumeMountRoute(
  req: JobRuntimeRequest<Record<string, string>, Record<string, unknown>>,
  res: Response,
) {
  return handleVolumeRequest(req, res, async (volumes) => {
    const { volume, alreadyMounted } = await volumes.mount(req.body);
    return {
      status: alreadyMounted ? 200 : 201,
      body: { volume },
    };
  });
}

export function deleteVolumeMountRoute(
  req: JobRuntimeRequest<{ name: string }>,
  res: Response,
) {
  return handleVolumeRequest(req, res, async (volumes) => {
    const force = req.query?.force === 'true' || req.query?.force === '1';
    const outcome = await volumes.unmount(req.params.name, { force });
    return {
      body: {
        unmounted: true,
        name: outcome.name,
        flushed: outcome.flushed,
        ...(outcome.flushError ? { flushError: outcome.flushError } : {}),
      },
    };
  });
}
