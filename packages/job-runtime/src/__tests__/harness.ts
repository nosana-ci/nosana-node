import express from 'express';
import WebSocket from 'ws';

import { createJobRuntimeHandler } from '../router.js';
import { createJobRuntimeWsConnectionHandler } from '../wsHandler.js';
import type { JobRuntimeDeps, JobRuntimeGroupOptions } from '../types.js';

/**
 * Serves the job API the way the node mounts it: under `/job/:jobId`, the job
 * taken from the path, with the WS protocol on the same server.
 */
export async function serveJobRuntime(
  deps: JobRuntimeDeps,
  options?: JobRuntimeGroupOptions,
) {
  const app = express();
  app.use(
    '/job/:jobId',
    createJobRuntimeHandler(deps, (req) => req.params.jobId, options),
  );

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));

  const wss = new WebSocket.Server({ server });
  wss.on('connection', createJobRuntimeWsConnectionHandler(deps, options));

  const { port } = server.address() as { port: number };

  return {
    origin: `http://127.0.0.1:${port}`,
    wsOrigin: `ws://127.0.0.1:${port}`,
    close: async () => {
      wss.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
