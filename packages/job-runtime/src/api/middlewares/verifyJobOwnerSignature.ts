import { PublicKey } from '@solana/web3.js';
import { NextFunction, RequestHandler, Response } from 'express';

import { JobRuntimeDeps, JobRuntimeRequest } from '../types.js';

/**
 * REST auth: the `authorization` header must be signed by the job's owner
 * (`job.project`), resolved onchain, over this job's address — a header signed
 * for another job is refused. Validation-only: it needs read-only RPC and no
 * keys.
 */
export function createVerifyJobOwnerSignatureMiddleware(
  deps: JobRuntimeDeps,
): RequestHandler {
  return async function verifyJobOwnerSignature(
    req: JobRuntimeRequest,
    res: Response,
    next: NextFunction,
  ) {
    const jobId = req.jobRuntime?.jobId;

    if (!jobId) {
      res.status(400).send('Expected jobId parameter.');
      return;
    }

    try {
      const job = await deps.chainJobs.get(jobId);

      if (!job) {
        res.status(400).send(`Could not find job with id ${jobId}`);
        return;
      }

      if (
        !deps.auth.validateHeader(req.headers, {
          key: 'authorization',
          expiry: job.timeout,
          publicKey: new PublicKey(job.project),
          expected_message: jobId,
        })
      ) {
        return res.status(401).send('Unauthorized Request');
      }

      next();
    } catch (error) {
      res.status(401).send(`Unauthorized Request: ${(error as Error).message}`);
    }
  } as RequestHandler;
}
