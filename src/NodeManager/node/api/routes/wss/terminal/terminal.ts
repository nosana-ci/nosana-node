import WebSocket from 'ws';
import { PublicKey } from '@solana/web3.js';

import { getSDK } from '../../../../../sdk/index.js';
import { configs } from '../../../../../configs/configs.js';
import { Provider } from '../../../../../provider/Provider.js';
import { TerminalSession } from '../../../../../provider/webTerminal.js';
import {
  TerminalAuthorizationRequest,
  validateTerminalAuthorizationRequest,
} from './terminalAuthorization.js';

const MAX_TERMINAL_INPUT_BYTES = 1024 * 64;

type TerminalRawData = Buffer | ArrayBuffer | Buffer[];

export type TerminalWSBody = TerminalAuthorizationRequest & {
  jobAddress: string;
  cols?: number;
  rows?: number;
};

/**
 * Validates a wallet-signed terminal grant and bridges an interactive PTY exec
 * session in the job container to the websocket.
 *
 * Wire protocol after the (already validated) handshake frame:
 *  - client -> node : JSON text frames
 *      { "type": "stdin",  "data": "<string>" }
 *      { "type": "resize", "cols": <n>, "rows": <n> }
 *  - node -> client : binary frames carry raw stdout/stderr bytes
 *      JSON text frame { "type": "exit",  "code": <n> } on shell exit
 *      JSON text frame { "type": "error", "message": "..." } on failure
 */
export async function wssTerminalRoute(
  ws: WebSocket,
  provider: Provider,
  nodeAddress: PublicKey,
  body: TerminalWSBody,
): Promise<void> {
  const jobId = body?.jobAddress;
  if (!jobId) {
    ws.close(1008, 'Expected body to contain jobAddress.');
    return;
  }

  const sdk = getSDK();

  let session: TerminalSession | undefined;

  try {
    const job = await sdk.jobs.get(jobId);
    if (!job) {
      ws.close(1008, `Could not find job with id ${jobId}`);
      return;
    }

    const authorization = validateTerminalAuthorizationRequest({
      body,
      expectedJobId: jobId,
      expectedNodeId: nodeAddress.toString(),
      expectedSigner: job.project.toString(),
      now: new Date(),
      network: configs().network,
    });

    session = await provider.createJobTerminalSession(jobId, {
      op: authorization.op,
      cols: body.cols,
      rows: body.rows,
    });
  } catch (error) {
    ws.close(4001, `Unauthorized Request: ${(error as Error).message}`);
    return;
  }

  bridgeTerminalSession(ws, session);
}

function bridgeTerminalSession(ws: WebSocket, session: TerminalSession): void {
  let closed = false;

  const cleanup = (code?: number) => {
    if (closed) return;
    closed = true;
    session.close();
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      try {
        ws.close(code ?? 1000);
      } catch {
        // best effort
      }
    }
  };

  session.stream.on('data', (chunk: Buffer) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(chunk, { binary: true });
    } catch {
      // best effort
    }
  });

  session.stream.on('end', async () => {
    const code = await session.inspectExitCode();
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'exit', code }));
      } catch {
        // best effort
      }
    }
    cleanup(1000);
  });

  session.stream.on('error', () => cleanup(1011));

  ws.on('message', (message: TerminalRawData, isBinary: boolean) => {
    if (closed) return;

    if (isBinary) {
      const buffer = toBuffer(message);
      if (buffer.byteLength > MAX_TERMINAL_INPUT_BYTES) return;
      session.stream.write(buffer);
      return;
    }

    let parsed: { type?: string; data?: string; cols?: number; rows?: number };
    try {
      parsed = JSON.parse(toBuffer(message).toString('utf8'));
    } catch {
      return;
    }

    switch (parsed.type) {
      case 'stdin':
        if (typeof parsed.data === 'string') {
          const buffer = Buffer.from(parsed.data, 'utf8');
          if (buffer.byteLength <= MAX_TERMINAL_INPUT_BYTES) {
            session.stream.write(buffer);
          }
        }
        break;
      case 'resize':
        if (
          typeof parsed.cols === 'number' &&
          typeof parsed.rows === 'number'
        ) {
          void session.resize({ cols: parsed.cols, rows: parsed.rows });
        }
        break;
      default:
        break;
    }
  });

  ws.on('close', () => cleanup());
  ws.on('error', () => cleanup(1011));
}

function toBuffer(data: TerminalRawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}
