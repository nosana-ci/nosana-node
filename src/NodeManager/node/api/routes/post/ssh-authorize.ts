import { PublicKey } from '@solana/web3.js';
import { Response } from 'express';
import { getSDK } from '../../../../sdk/index.js';
import { getSshUserForJob } from '../../../../provider/sshGateway.js';
import {
  isActiveSshFlow,
  SshAccessError,
  validateSshKey,
  validateSshExpiry,
} from '../../../../provider/SshAccessManager.js';
import { NodeAPIRequest } from '../../types/index.js';

export type SshAuthorizationRequestBody = {
  sshPublicKey: string;
  expiresAt?: string;
};

async function handleSshRequest(
  req: NodeAPIRequest<{ jobId: string }, unknown>,
  res: Response,
  action: (
    jobId: string,
  ) => Promise<{ status?: number; body: Record<string, unknown> }>,
) {
  try {
    const jobId = req.params.jobId;
    const flow = req.repository?.getFlow(jobId);
    if (!flow || !isActiveSshFlow(flow))
      throw new SshAccessError('Could not find active job', 404);
    let authorized = false;
    try {
      authorized = getSDK().authorization.validateHeader(req.headers, {
        publicKey: new PublicKey(flow.project),
      });
    } catch {
      /* Return a stable error without including credentials. */
    }
    if (!authorized)
      throw new SshAccessError(
        'Unauthorized Request: expected a valid Authorization header',
        401,
      );
    if (!req.provider)
      throw new SshAccessError('SSH provider is not available', 503);
    const result = await action(jobId);
    res
      .status(result.status ?? 200)
      .json({ job: jobId, sshUser: getSshUserForJob(jobId), ...result.body });
  } catch (error) {
    res.status(error instanceof SshAccessError ? error.status : 502).json({
      error:
        error instanceof SshAccessError
          ? error.message
          : 'Could not apply SSH access on the node',
    });
  }
}

export async function postSshAuthorizeRoute(
  req: NodeAPIRequest<{ jobId: string }, SshAuthorizationRequestBody>,
  res: Response,
) {
  return handleSshRequest(req, res, async (jobId) => {
    const sshPublicKey = validateSshKey(req.body?.sshPublicKey);
    const expiresAt = validateSshExpiry(req.body?.expiresAt);
    await req.provider!.authorizeSshKeyForJob(jobId, sshPublicKey, expiresAt);
    return {
      status: 201,
      body: {
        authorized: true,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      },
    };
  });
}

export async function getSshKeysRoute(
  req: NodeAPIRequest<{ jobId: string }>,
  res: Response,
) {
  return handleSshRequest(req, res, async (jobId) => ({
    body: { keys: await req.provider!.listSshKeysForJob(jobId) },
  }));
}

export async function putSshKeysRoute(
  req: NodeAPIRequest<{ jobId: string }, { publicKeys: string[] }>,
  res: Response,
) {
  return handleSshRequest(req, res, async (jobId) => {
    if (!Array.isArray(req.body?.publicKeys))
      throw new SshAccessError('Expected publicKeys array', 400);
    return {
      body: {
        keys: await req.provider!.replaceSshKeysForJob(
          jobId,
          req.body.publicKeys,
        ),
      },
    };
  });
}

export async function deleteSshKeyRoute(
  req: NodeAPIRequest<{ jobId: string }, { sshPublicKey: string }>,
  res: Response,
) {
  return handleSshRequest(req, res, async (jobId) => {
    await req.provider!.revokeSshKeyForJob(
      jobId,
      validateSshKey(req.body?.sshPublicKey),
    );
    return { body: { revoked: true } };
  });
}
