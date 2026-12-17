import type { Response } from 'express';
import type { JobDefinition } from '@nosana/kit';

import { isStagingPathConflict } from '../../provider/rclone/rcloneOpTargets.js';
import type {
  JobRuntimeRequest,
  JobVolumesPort,
  MountVolumeOpContext,
} from '../types.js';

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

function collectOpContext(definition?: JobDefinition): MountVolumeOpContext | undefined {
  if (!definition || !Array.isArray(definition.ops)) return undefined;
  const validOpIds = new Set<string>();
  const stagingSkippedOpIds = new Set<string>();
  for (const op of definition.ops) {
    if (op.type !== 'container/run' || typeof op.id !== 'string' || op.id.length === 0) {
      continue;
    }
    const opVolumes = (op.args as { volumes?: Array<{ dest?: string }> } | undefined)?.volumes;
    const conflictsStaging = opVolumes?.some(
      (vol) => typeof vol.dest === 'string' && isStagingPathConflict(vol.dest),
    );
    if (conflictsStaging) stagingSkippedOpIds.add(op.id);
    else validOpIds.add(op.id);
  }
  return { validOpIds, stagingSkippedOpIds };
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
    opContext?: MountVolumeOpContext,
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
    const result = await action(deps.volumes, collectOpContext(flow.jobDefinition));
    res.status(result.status ?? 200).json(result.body);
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
  return handleVolumeRequest(req, res, async (volumes, opContext) => {
    if (!opContext) {
      throw new VolumeRouteError('Job definition has not been set yet', 409);
    }
    const { volume, alreadyMounted } = await volumes.mount(req.body, opContext);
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
    const outcome = await volumes.unmount(req.params.name);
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
