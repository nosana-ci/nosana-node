import cors from 'cors';
import express, { Request, Response } from 'express';
import WebSocket from 'ws';
import { createServer, Server } from 'http';
import type { Socket } from 'net';

import type { JobRuntimeDeps, JobRuntimeGroupOptions } from './api/types.js';
import { createJobRuntimeHandler, RUNTIME_HTTP_PATHS } from './api/router.js';
import { createJobRuntimeWsConnectionHandler } from './api/wsHandler.js';

const RUNTIME_ONLY: JobRuntimeGroupOptions = { groups: ['runtime'] };

/**
 * The largest WS frame accepted, before any auth. Subscribe messages are a
 * few hundred bytes and terminal input is keystrokes or a paste; `ws`'s
 * default of 100 MiB would let anyone make the sidecar buffer that much.
 */
const WS_MAX_PAYLOAD = 1024 * 1024;

/**
 * The sidecar's HTTP + WS server for its one job, serving the runtime route
 * group only. The same paths are served twice so a client can use either
 * base: flat at `/` and under `/job/<jobAddress>` like the node. A
 * `/job/<other id>` request falls through to a 404. `GET /` answers the job
 * address, unauthenticated, as liveness (the node answers its own address).
 * The flat mount answers only the runtime paths, so any other path is a 404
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
    this.app.use(cors());

    this.app.get('/', (_: Request, res: Response) => {
      res.json(this.jobAddress);
    });
    this.app.use(
      '/job/:jobId',
      createJobRuntimeHandler(
        deps,
        (req) =>
          req.params.jobId === this.jobAddress ? this.jobAddress : undefined,
        RUNTIME_ONLY,
      ),
    );
    this.app.all(
      RUNTIME_HTTP_PATHS,
      createJobRuntimeHandler(deps, () => this.jobAddress, RUNTIME_ONLY),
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
      createJobRuntimeWsConnectionHandler(this.deps, RUNTIME_ONLY),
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
