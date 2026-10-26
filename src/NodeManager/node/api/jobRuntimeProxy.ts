import http from 'http';
import WebSocket from 'ws';
import type { NextFunction, Request, Response } from 'express';

import { configs } from '../../configs/configs.js';

/**
 * A running job's API is served by its runtime sidecar, at
 * `https://<job>.<frp server>`. The node's own `/job/<job>/...` routes and WS
 * paths forward to it, so clients of the node's job API keep working, and say
 * where the job's API lives now.
 */

/** Where the job's runtime serves its job API; undefined when it has none. */
export type JobRuntimeLocator = (jobId: string) => Promise<string | undefined>;

/**
 * When the node's job API began forwarding to job runtimes (RFC 9745's
 * `Deprecation`, seconds since the epoch).
 */
const NODE_JOB_API_DEPRECATED_AT = Date.UTC(2026, 9, 20) / 1000;

/** Hop-by-hop headers (RFC 9110 §7.6.1), which a proxy does not forward. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

function forwardable(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !HOP_BY_HOP.has(name.toLowerCase())),
  );
}

/** The job's own API, where this request belongs from now on. */
function successor(jobId: string, path: string): string {
  return `https://${jobId}.${configs().frp.serverAddr}${path}`;
}

/**
 * Forwards `/job/<job>/...` to the job's runtime while it has one, request
 * and answer streamed as they are (an SSE answer stays open). Mounted before
 * the node's body parsing and auth: the runtime checks the job owner's
 * signature itself. A job without a runtime falls through to the node's
 * own routes.
 */
export function jobRuntimeHttpProxy(locate: JobRuntimeLocator) {
  return async (req: Request<{ jobId: string }>, res: Response, next: NextFunction) => {
    const { jobId } = req.params;
    const target = await locate(jobId).catch(() => undefined);
    if (!target) return next();

    const path = req.originalUrl;
    const upstream = http.request(`${target}${path}`, {
      method: req.method,
      headers: forwardable(req.headers),
    });

    upstream.on('response', (answer) => {
      res.writeHead(answer.statusCode ?? 502, {
        ...forwardable(answer.headers),
        Deprecation: `@${NODE_JOB_API_DEPRECATED_AT}`,
        Link: `<${successor(jobId, path)}>; rel="successor-version"`,
      });
      answer.pipe(res);
    });
    upstream.on('error', () => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.status(503).send('The job runtime is not reachable');
    });
    // A client that leaves (an SSE reader closing) ends the upstream request.
    res.on('close', () => upstream.destroy());

    req.pipe(upstream);
  };
}

/** The WS paths a job's runtime serves for the node: `/status` stays the
 * node's, which streams the node's own progress through the job. */
export const JOB_RUNTIME_WS_PATHS = new Set(['/log', '/flog', '/terminal']);

/**
 * Hands a WS connection over to the job's runtime: the frames it sent before
 * this was decided (the subscribe frame first) and everything after go to the
 * runtime, and its answers come back. Either side closing closes the other.
 */
export function pipeToJobRuntime(
  client: WebSocket,
  target: string,
  jobId: string,
  earlyFrames: WebSocket.Data[],
): void {
  const upstream = new WebSocket(`${target.replace(/^http/, 'ws')}/job/${jobId}`);
  // A text frame arrives as a string and a binary one as a Buffer, and each
  // is sent on as the same kind of frame.
  const pending = [...earlyFrames];

  client.on('message', (data) => {
    if (upstream.readyState === WebSocket.OPEN) upstream.send(data);
    else pending.push(data);
  });

  upstream.on('open', () => {
    for (const data of pending.splice(0)) upstream.send(data);
  });
  upstream.on('message', (data) => {
    if (client.readyState === WebSocket.OPEN) client.send(data);
  });

  upstream.on('close', (code, reason) => {
    if (client.readyState === WebSocket.OPEN) {
      // 1005/1006 are reported, never sent.
      client.close(code === 1005 || code === 1006 ? 1011 : code, reason);
    }
  });
  upstream.on('error', () => {
    if (client.readyState === WebSocket.OPEN) {
      client.close(1011, 'The job runtime is not reachable');
    }
  });
  client.on('close', () => upstream.close());
}
