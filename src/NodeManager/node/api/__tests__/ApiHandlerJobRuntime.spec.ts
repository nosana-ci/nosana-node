import http from 'http';
import type { AddressInfo } from 'net';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { address } from '@nosana/kit';

import { ApiHandler } from '../ApiHandler.js';

vi.mock('../../../configs/configs.js', () => ({
  configs: () => ({ frp: { serverAddr: 'frp.example' } }),
}));

vi.mock('../../../sdk/index.js', () => ({
  getKit: () => ({ jobs: { get: async () => null } }),
}));

const NODE = address('11111111111111111111111111111111');
const JOB = 'So11111111111111111111111111111111111111112';
const OTHER_JOB = 'SysvarC1ock11111111111111111111111111111111';

/**
 * The node's WS dispatch with a job running in its runtime: which frames go
 * to the runtime and which the node answers itself.
 */
describe('ApiHandler with a job runtime', () => {
  let runtime: http.Server;
  let runtimeWs: WebSocket.Server;
  let runtimeUrl: string;
  let handler: ApiHandler;
  let nodeWs: string;
  let received: string[];

  beforeEach(async () => {
    received = [];
    runtime = http.createServer();
    runtimeWs = new WebSocket.Server({ server: runtime });
    runtimeWs.on('connection', (ws) =>
      ws.on('message', (data) => {
        received.push(String(data));
        ws.send(`runtime:${data}`);
      }),
    );
    await new Promise<void>((resolve) => runtime.listen(0, '127.0.0.1', resolve));
    runtimeUrl = `http://127.0.0.1:${(runtime.address() as AddressInfo).port}`;

    handler = new ApiHandler(
      NODE,
      {} as any,
      {} as any,
      0,
      async (jobId) => (jobId === JOB ? runtimeUrl : undefined),
    );
    await (handler as any).listen();
    await (handler as any).startWebSocketServer();
    nodeWs = `ws://127.0.0.1:${((handler as any).server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const client of runtimeWs.clients) client.terminate();
    handler.stopServerAndWebSocket();
    runtimeWs.close();
    await new Promise((resolve) => runtime.close(resolve));
  });

  const connect = async () => {
    const ws = new WebSocket(nodeWs);
    await new Promise((resolve) => ws.once('open', resolve));
    return ws;
  };

  it('hands a running job’s terminal to its runtime, keystrokes sent at once included', async () => {
    const ws = await connect();
    const answers: string[] = [];
    ws.on('message', (data) => answers.push(String(data)));

    const subscribe = JSON.stringify({ path: '/terminal', body: { jobAddress: JOB } });
    ws.send(subscribe);
    ws.send('ls\n');

    await vi.waitFor(() => expect(received).toEqual([subscribe, 'ls\n']));
    await vi.waitFor(() => expect(answers).toEqual([`runtime:${subscribe}`, 'runtime:ls\n']));
    ws.close();
  });

  it('hands a running job’s container log stream to its runtime', async () => {
    const ws = await connect();
    const subscribe = JSON.stringify({ path: '/flog', header: 'h', body: { jobAddress: JOB } });

    ws.send(subscribe);

    await vi.waitFor(() => expect(received).toEqual([subscribe]));
    ws.close();
  });

  it('keeps the node’s own state stream, and other jobs, to itself', async () => {
    for (const frame of [
      { path: '/status', header: 'h', body: { jobAddress: JOB } },
      { path: '/flog', header: 'h', body: { jobAddress: OTHER_JOB } },
    ]) {
      const ws = await connect();
      const closed = new Promise<number>((resolve) =>
        ws.once('close', (code) => resolve(code)),
      );

      ws.send(JSON.stringify(frame));

      // The node's own auth: the (mocked) chain knows no such job.
      expect(await closed).toBe(1008);
    }
    expect(received).toEqual([]);
  });
});
