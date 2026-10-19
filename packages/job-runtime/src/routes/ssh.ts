import { Response } from 'express';
import {
  isValidSshPublicKey,
  requireFutureSshExpiry,
  SSH_USERNAME,
} from '@nosana/ssh';

import { JobRuntimeRequest, SshAccessPort } from '../types.js';

export type SshAuthorizationRequestBody = {
  sshPublicKey: string;
  expiresAt?: string;
};

class SshRouteError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

function validateSshKey(value: unknown): string {
  if (typeof value !== 'string' || !isValidSshPublicKey(value)) {
    throw new SshRouteError('Invalid SSH public key', 400);
  }
  return value.trim();
}

function validateSshExpiry(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return requireFutureSshExpiry(value);
  } catch (error) {
    throw new SshRouteError(
      error instanceof Error ? error.message : 'Invalid SSH expiry',
      400,
    );
  }
}

function errorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 600
    ? status
    : undefined;
}

/**
 * The job owner's signature has already been checked by the router's
 * middleware; this only maps the SSH operation onto an active flow and onto
 * HTTP statuses.
 */
async function handleSshRequest(
  req: JobRuntimeRequest,
  res: Response,
  action: (
    ssh: SshAccessPort,
    jobId: string,
  ) => Promise<{ status?: number; body: Record<string, unknown> }>,
) {
  const { jobId, deps } = req.jobRuntime!;
  try {
    // A job accepts SSH changes until its flow reaches a final status.
    const flow = deps.flows.getFlow(jobId);
    if (
      !flow ||
      ['success', 'failed', 'stopped'].includes(flow.state?.status)
    )
      throw new SshRouteError('Could not find active job', 404);
    if (!deps.ssh) throw new SshRouteError('SSH provider is not available', 503);
    const result = await action(deps.ssh, jobId);
    res
      .status(result.status ?? 200)
      .json({ job: jobId, sshUser: SSH_USERNAME, ...result.body });
  } catch (error) {
    const status = errorStatus(error);
    res.status(status ?? 502).json({
      error:
        status !== undefined && error instanceof Error
          ? error.message
          : 'Could not apply SSH access on the node',
    });
  }
}

export function postSshAuthorizeRoute(
  req: JobRuntimeRequest<Record<string, string>, SshAuthorizationRequestBody>,
  res: Response,
) {
  return handleSshRequest(req, res, async (ssh, jobId) => {
    const sshPublicKey = validateSshKey(req.body?.sshPublicKey);
    const expiresAt = validateSshExpiry(req.body?.expiresAt);
    await ssh.authorize(jobId, sshPublicKey, expiresAt);
    return {
      status: 201,
      body: {
        authorized: true,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      },
    };
  });
}

export function getSshKeysRoute(req: JobRuntimeRequest, res: Response) {
  return handleSshRequest(req, res, async (ssh, jobId) => ({
    body: { keys: await ssh.list(jobId) },
  }));
}

export function deleteSshKeyRoute(
  req: JobRuntimeRequest<Record<string, string>, { sshPublicKey: string }>,
  res: Response,
) {
  return handleSshRequest(req, res, async (ssh, jobId) => {
    await ssh.revoke(jobId, validateSshKey(req.body?.sshPublicKey));
    return { body: { revoked: true } };
  });
}
