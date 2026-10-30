import { vi } from 'vitest';
import {
  getAddressDecoder,
  getBase64Decoder,
  type Address,
  type ReadonlyUint8Array,
} from '@solana/kit';

/** A fresh address. */
export const randomAddress = (): Address =>
  getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));

/** An account, as an RPC notification carries it: its data in base64. */
export function rpcAccount(data: ReadonlyUint8Array, owner: Address) {
  return {
    data: [getBase64Decoder().decode(data), 'base64'] as const,
    executable: false,
    lamports: 1n,
    owner,
    space: BigInt(data.length),
  };
}

/**
 * An RPC subscription the test feeds: `subscribe` stands in for the kit's
 * `.subscribe({ abortSignal })`, `push` hands it a notification, and
 * `signals` holds each abort signal it was subscribed with.
 */
export function fakeSubscription<T>() {
  const signals: AbortSignal[] = [];
  const pending: T[] = [];
  let wake: (() => void) | undefined;
  let dropped = false;

  const subscribe = vi.fn(async ({ abortSignal }: { abortSignal: AbortSignal }) => {
    signals.push(abortSignal);
    abortSignal.addEventListener('abort', () => wake?.());
    return {
      async *[Symbol.asyncIterator]() {
        while (!abortSignal.aborted) {
          if (dropped) {
            dropped = false;
            throw new Error('websocket closed');
          }
          if (pending.length) {
            yield pending.shift()!;
            continue;
          }
          await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    };
  });

  return {
    subscribe,
    signals,
    push(notification: T) {
      pending.push(notification);
      wake?.();
    },
    /** Ends the subscription with an error, as a dropped websocket does. */
    drop() {
      dropped = true;
      wake?.();
    },
  };
}
