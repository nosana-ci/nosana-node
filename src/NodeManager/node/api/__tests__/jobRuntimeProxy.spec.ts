import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { jobRuntimeHttpProxy, pipeToJobRuntime } from '../jobRuntimeProxy.js';

vi.mock('../../../configs/configs.js', () => ({
  configs: () => ({ frp: { serverAddr: 'frp.example' } }),
}));

const JOB = 'JobAddr1111111111111111111111111111111111111';

/** Listens on a free port; answers its base URL. */
async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * The node's API in front of a job's runtime: the proxy, mounted as the
 * node mounts it (before its body parsing), with a node route behind it.
 */
describe('the node’s job API forwarding to a job runtime', () => {
  let runtime: http.Server;
  let runtimeWs: WebSocket.Server;
  let runtimeUrl: string;
  let node: http.Server;
  let nodeUrl: string;
  let located: string | undefined;
  let seen: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }>;
  let upstreamRequestClosed: Promise<void>;

  beforeEach(async () => {
    seen = [];
    let markClosed!: () => void;
    upstreamRequestClosed = new Promise((resolve) => (markClosed = resolve));

    runtime = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });

      if (req.url?.endsWith('/info')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: first\n\n');
        res.on('close', markClosed);
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json', 'x-runtime': 'yes' });
      res.end(JSON.stringify({ from: 'runtime' }));
    });
    runtimeWs = new WebSocket.Server({ noServer: true });
    runtime.on('upgrade', (req, socket, head) =>
      runtimeWs.handleUpgrade(req, socket as any, head, (ws) =>
        runtimeWs.emit('connection', ws, req),
      ),
    );
    runtimeUrl = await listen(runtime);
    located = runtimeUrl;

    const app = express();
    app.use('/job/:jobId', jobRuntimeHttpProxy(async () => located));
    app.use(express.json());
    app.all('/job/:jobId/*', (_req, res) => {
      res.status(200).send('from the node');
    });
    node = http.createServer(app);
    nodeUrl = await listen(node);
  });

  afterEach(async () => {
    for (const client of runtimeWs.clients) client.terminate();
    runtimeWs.close();
    runtime.closeAllConnections();
    node.closeAllConnections();
    await Promise.all(
      [runtime, node].map(
        (server) => new Promise((resolve) => server.close(() => resolve(undefined))),
      ),
    );
  });

  it('forwards the request as it came, and says where the job’s API is now', async () => {
    const response = await fetch(`${nodeUrl}/job/${JOB}/job-definition?x=1`, {
      method: 'POST',
      headers: { authorization: 'owner', 'content-type': 'application/json' },
      body: '{"ops":[]}',
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ from: 'runtime' });
    expect(response.headers.get('x-runtime')).toBe('yes');
    expect(response.headers.get('deprecation')).toMatch(/^@\d+$/);
    expect(response.headers.get('link')).toBe(
      `<https://${JOB}.frp.example/job/${JOB}/job-definition?x=1>; rel="successor-version"`,
    );
    expect(seen).toEqual([
      expect.objectContaining({
        method: 'POST',
        url: `/job/${JOB}/job-definition?x=1`,
        body: '{"ops":[]}',
        headers: expect.objectContaining({ authorization: 'owner' }),
      }),
    ]);
  });

  it('streams an answer that stays open, and ends it when the client leaves', async () => {
    const controller = new AbortController();
    const response = await fetch(`${nodeUrl}/job/${JOB}/info`, {
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const { value } = await reader.read();

    expect(new TextDecoder().decode(value)).toBe('data: first\n\n');
    controller.abort();
    await upstreamRequestClosed;
  });

  it('leaves a job without a runtime to the node’s own routes', async () => {
    located = undefined;

    const response = await fetch(`${nodeUrl}/job/${JOB}/ops`);

    expect(await response.text()).toBe('from the node');
    expect(seen).toEqual([]);
  });

  it('answers 503 when the job’s runtime does not answer', async () => {
    located = 'http://127.0.0.1:1';

    const response = await fetch(`${nodeUrl}/job/${JOB}/ops`);

    expect(response.status).toBe(503);
  });

  describe('WS', () => {
    let wss: WebSocket.Server;
    let wsUrl: string;
    let target: string;

    beforeEach(async () => {
      target = runtimeUrl;
      const server = http.createServer();
      wss = new WebSocket.Server({ server });
      wss.on('connection', (ws) =>
        ws.once('message', (first) => pipeToJobRuntime(ws, target, JOB, [first])),
      );
      wsUrl = (await listen(server)).replace('http', 'ws');
    });

    afterEach(() => {
      for (const client of wss.clients) client.terminate();
      wss.close();
    });

    const open = async () => {
      const client = new WebSocket(wsUrl);
      await new Promise((resolve) => client.once('open', resolve));
      return client;
    };

    it('hands the subscribe frame and what follows to the runtime, and its answers back', async () => {
      const received: WebSocket.Data[] = [];
      runtimeWs.on('connection', (ws, req) => {
        expect(req.url).toBe(`/job/${JOB}`);
        ws.on('message', (data) => {
          received.push(data);
          ws.send(`echo:${data}`);
        });
      });
      const client = await open();
      const answers: string[] = [];
      client.on('message', (data) => answers.push(String(data)));

      client.send('{"path":"/flog","header":"owner","body":{}}');
      client.send('more');

      await vi.waitFor(() => expect(answers).toHaveLength(2));
      expect(received.map(String)).toEqual([
        '{"path":"/flog","header":"owner","body":{}}',
        'more',
      ]);
      expect(answers).toEqual([
        'echo:{"path":"/flog","header":"owner","body":{}}',
        'echo:more',
      ]);
      client.close();
    });

    it('closes the client with the runtime’s code, and the runtime with the client', async () => {
      runtimeWs.on('connection', (ws) =>
        ws.once('message', () => ws.close(3003, 'Invalid Path')),
      );
      const client = await open();
      const closed = new Promise<number>((resolve) =>
        client.once('close', (code) => resolve(code)),
      );

      client.send('{"path":"/nope"}');

      expect(await closed).toBe(3003);
    });

    it('ends the runtime’s side when the client leaves', async () => {
      const upstreamClosed = new Promise<void>((resolve) =>
        runtimeWs.on('connection', (ws) => ws.once('close', () => resolve())),
      );
      const client = await open();
      client.send('{"path":"/flog"}');
      await vi.waitFor(() => expect(runtimeWs.clients.size).toBe(1));

      client.close();

      await upstreamClosed;
    });

    it('closes the client when the runtime does not answer', async () => {
      target = 'http://127.0.0.1:1';
      const client = await open();
      const closed = new Promise<number>((resolve) =>
        client.once('close', (code) => resolve(code)),
      );

      client.send('{"path":"/flog"}');

      expect(await closed).toBe(1011);
    });
  });
});
