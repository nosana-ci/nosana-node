import type { AddressInfo } from 'net';
import WebSocket from 'ws';
import {
  isSolanaError,
  SOLANA_ERROR__RPC_SUBSCRIPTIONS__CHANNEL_CONNECTION_CLOSED,
} from '@solana/kit';
import { address, createNosanaClient, NosanaNetwork } from '@nosana/kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { watch } from '../subscription.js';

const ACCOUNT = address('11111111111111111111111111111111');

/**
 * A Solana RPC PubSub endpoint, as far as `accountNotifications` goes: it
 * grants every subscription and notifies each, every 100 ms, of an account
 * whose lamports are the subscription's id.
 */
class PubSubServer {
  readonly connections: WebSocket[] = [];
  readonly closes: number[] = [];
  private readonly server: WebSocket.Server;
  private nextId = 1;

  private constructor(server: WebSocket.Server) {
    this.server = server;
    server.on('connection', (socket) => this.serve(socket));
  }

  static async listen(): Promise<PubSubServer> {
    const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    return new PubSubServer(server);
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    for (const socket of this.connections) socket.terminate();
    this.server.close();
  }

  private serve(socket: WebSocket): void {
    this.connections.push(socket);
    const subscriptions = new Set<number>();
    socket.on('message', (raw) => {
      const request = JSON.parse(raw.toString());
      if (request.method === 'ping') return;
      if (request.method === 'accountSubscribe') {
        const id = this.nextId++;
        subscriptions.add(id);
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: id }));
        return;
      }
      if (request.method === 'accountUnsubscribe') {
        subscriptions.delete(request.params[0]);
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: true }));
      }
    });
    const notifying = setInterval(() => {
      for (const id of subscriptions) {
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'accountNotification',
            params: {
              subscription: id,
              result: {
                context: { slot: 1 },
                value: {
                  lamports: id,
                  data: ['', 'base64'],
                  owner: ACCOUNT,
                  executable: false,
                  rentEpoch: 0,
                  space: 0,
                },
              },
            },
          }),
        );
      }
    }, 100);
    socket.on('close', (code) => {
      clearInterval(notifying);
      this.closes.push(code);
    });
  }
}

/**
 * The kit's subscriptions the node watches run on the WebSocket the runtime
 * provides: Node's own from Node 22, the `ws` package before that. `watch`
 * relies on a dropped connection ending the subscription with an error, and
 * on an abort ending it quietly, so both are tried here on the kit's real
 * channel against a real server, on whichever implementation this runtime
 * has.
 *
 * A server closing the connection normally (code 1000) is no error to
 * @solana/kit's channel, which would leave such a subscription open and
 * silent for good: @nosana/kit reports it, the next time its autopinger
 * sends on the closed connection (every 5 s while idle), so `watch`
 * subscribes again after that as it does after a drop.
 */
describe('the kit’s subscriptions over the runtime’s WebSocket', () => {
  let server: PubSubServer;
  let controller: AbortController;

  beforeEach(async () => {
    server = await PubSubServer.listen();
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
    server.close();
  });

  const subscribe = (abortSignal: AbortSignal) =>
    createNosanaClient(NosanaNetwork.DEVNET, {
      logLevel: 'error',
      solana: { rpcEndpoint: 'http://127.0.0.1:1', wsEndpoint: server.url },
    })
      .solana.rpcSubscriptions.accountNotifications(ACCOUNT, {
        encoding: 'base64',
        commitment: 'confirmed',
      })
      .subscribe({ abortSignal });

  it('hands notifications to the watcher until it aborts, which closes the connection', async () => {
    const lamports: bigint[] = [];
    const watching = watch(
      subscribe,
      ({ value }) => lamports.push(value.lamports),
      controller.signal,
    );

    await vi.waitFor(() => expect(lamports).toEqual([1n]));
    controller.abort();
    await watching;

    await vi.waitFor(() => expect(server.closes).toEqual([1000]));
    expect(server.connections).toHaveLength(1);
  });

  it('ends the subscription with an error when the connection drops', async () => {
    const notifications = await subscribe(controller.signal);
    const consumed = (async () => {
      for await (const { value } of notifications) {
        expect(value.lamports).toBe(1n);
        server.connections[0].terminate();
      }
    })();

    await expect(consumed).rejects.toSatisfy((error) =>
      isSolanaError(error, SOLANA_ERROR__RPC_SUBSCRIPTIONS__CHANNEL_CONNECTION_CLOSED),
    );
  });

  it('so the watcher subscribes again, on a new connection, after a drop', async () => {
    const lamports: bigint[] = [];
    void watch(subscribe, ({ value }) => lamports.push(value.lamports), controller.signal);

    await vi.waitFor(() => expect(lamports).toEqual([1n]));
    server.connections[0].terminate();

    // `watch` waits 5 s before it subscribes again.
    await vi.waitFor(() => expect(lamports).toContain(2n), { timeout: 8_000 });
    expect(server.connections).toHaveLength(2);
  }, 10_000);

  it('ends the subscription with an error when the server closes the connection normally', async () => {
    const notifications = await subscribe(controller.signal);
    const consumed = (async () => {
      for await (const { value } of notifications) {
        expect(value.lamports).toBe(1n);
        server.connections[0].close(1000, 'going away');
      }
    })();

    // Reported by the kit's next ping, up to 5 s after the close.
    await expect(consumed).rejects.toSatisfy((error) =>
      isSolanaError(error, SOLANA_ERROR__RPC_SUBSCRIPTIONS__CHANNEL_CONNECTION_CLOSED),
    );
    expect(server.closes).toEqual([1000]);
  }, 10_000);

  it('so the watcher subscribes again, on a new connection, after a normal close', async () => {
    const lamports: bigint[] = [];
    void watch(subscribe, ({ value }) => lamports.push(value.lamports), controller.signal);

    await vi.waitFor(() => expect(lamports).toEqual([1n]));
    server.connections[0].close(1000, 'going away');

    // Up to 5 s until the kit reports the close, then `watch` waits 5 s.
    await vi.waitFor(() => expect(lamports).toContain(2n), { timeout: 14_000 });
    expect(server.connections).toHaveLength(2);
  }, 16_000);
});
