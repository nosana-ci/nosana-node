import cors from 'cors';
import express, { Request, Response } from 'express';
import WebSocket from 'ws';
import { createServer, Server } from 'http';
import type { Socket } from 'net';

import type { JobRuntimeDeps } from './api/types.js';
import {
  createJobRuntimeHandler,
  NODE_COMPAT_JOB_RUNTIME_GROUPS,
} from './api/router.js';
import { JOB_RUNTIME_PATHS } from './api/paths.js';
import { createJobRuntimeWsConnectionHandler } from './api/wsHandler.js';

/**
 * The largest WS frame accepted, before any auth. Subscribe messages are a
 * few hundred bytes and terminal input is keystrokes or a paste; `ws`'s
 * default of 100 MiB would let anyone make the sidecar buffer that much.
 */
const WS_MAX_PAYLOAD = 1024 * 1024;

/**
 * The sidecar's HTTP + WS server for its one job: the whole job API, since the
 * job runs here. Legacy node-compatible paths (`engine`, `runtime`) are also
 * served under `/job/<jobAddress>` for the node's deprecated proxy; newer
 * Job-API-only routes (such as `/volumes`, `/files*`) are served flat at `/` only. A
 * `/job/<other id>` request falls through to a 404. `GET /` answers the job
 * address, unauthenticated, as liveness (the node answers its own address).
 * The flat mount answers only the job API's paths, so any other path is a 404
 * before the owner's signature is checked or the job looked up onchain; under
 * `/job/<jobAddress>` the signature is checked first, as on the node.
 */
export class JobRuntimeServer {
  readonly app = express();
  readonly server: Server;
  private readonly wss = new WebSocket.Server({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD,
  });

  constructor(
    private readonly deps: JobRuntimeDeps,
    private readonly jobAddress: string,
  ) {
    this.app.use(
      cors({
        exposedHeaders: [
          'Content-Disposition',
          'Content-Length',
          'X-File-Truncated',
          'X-File-Total-Size',
        ],
      }),
    );

    this.app.get('/', (_: Request, res: Response) => {
      res.json(this.jobAddress);
    });
    this.app.use(
      '/job/:jobId',
      createJobRuntimeHandler(
        deps,
        (req) =>
          req.params.jobId === this.jobAddress ? this.jobAddress : undefined,
        { groups: NODE_COMPAT_JOB_RUNTIME_GROUPS },
      ),
    );
    this.app.all(
      Object.values(JOB_RUNTIME_PATHS),
      createJobRuntimeHandler(deps, () => this.jobAddress),
    );

    this.server = createServer(this.app);

    // Mirrors the node's ApiHandler: the WS protocol names its path in the
    // first message, so an upgrade on any URL is the same endpoint.
    this.server.on('upgrade', (request, socket, head) => {
      this.wss.handleUpgrade(request, socket as Socket, head, (ws) => {
        this.wss.emit('connection', ws, request);
      });
    });
    this.wss.on(
      'connection',
      createJobRuntimeWsConnectionHandler(this.deps),
    );
  }

  /** Resolves with the bound port (pass 0 for any free one). */
  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, () => {
        this.server.off('error', reject);
        resolve((this.server.address() as { port: number }).port);
      });
    });
  }

  async close(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
