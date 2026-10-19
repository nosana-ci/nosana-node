import WebSocket from 'ws';
import { PublicKey } from '@solana/web3.js';

import { JobRuntimeDeps, WSBody } from '../types.js';
import { closeWith } from '../wsClose.js';

type WSNext = (ws: WebSocket, headers: string, body: WSBody) => void;

/**
 * WS auth: the subscribe message's `header` must be signed by the job's owner
 * (`job.project`), resolved onchain from `body.jobAddress`, over that job's
 * address.
 */
export async function verifyWSJobOwnerSignature(
  deps: JobRuntimeDeps,
  ws: WebSocket,
  headers: string,
  body: WSBody,
  nextFunction: WSNext,
) {
  const jobId = body.jobAddress;

  if (!jobId) {
    ws.close(1008, 'Expected body to contain jobAddress.');
    return;
  }

  try {
    const job = await deps.chainJobs.get(jobId);

    if (!job) {
      closeWith(ws, 1008, `Could not find job with id ${jobId}`);
      return;
    }

    try {
      if (
        deps.auth.validate(headers, {
          publicKey: new PublicKey(job.project),
          expected_message: jobId,
        })
      ) {
        await nextFunction(ws, headers, body);
      }
    } catch (_) {
      ws.close(4001, 'Unauthorized Request');
    }
  } catch (error) {
    closeWith(ws, 4001, `Unauthorized Request: ${(error as Error).message}`);
  }
}
