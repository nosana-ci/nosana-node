import WebSocket from 'ws';
import { address, validate } from '@nosana/kit';
import { getAddressEncoder } from '@solana/kit';

import { getKit } from '../../../../sdk/index.js';
import { WSBody } from '../../types/index.js';

export async function verifyWSJobOwnerSignatureMiddleware(
  ws: WebSocket,
  headers: string,
  body: WSBody,
  nextFunction: (
    ws: WebSocket,
    headers: string,
    body: WSBody,
  ) => void,
) {
  const kit = getKit();
  const jobId = body.jobAddress;

  if (!jobId) {
    ws.close(1008, 'Expected body to contain jobAddress.');
    return;
  }

  try {
    const job = await kit.jobs.get(address(jobId));

    if (!job) {
      ws.close(1008, `Could not find job with id ${jobId}`);
      return;
    }

    try {
      if (
        validate(
          headers,
          new Uint8Array(getAddressEncoder().encode(job.project)),
          { expected_message: jobId },
        )
      ) {
        await nextFunction(ws, headers, body);
      }
    } catch (_) {
      ws.close(4001, 'Unauthorized Request');
    }
  } catch (error) {
    ws.close(4001, `Unauthorized Request: ${(error as Error).message}`);
  }
}
