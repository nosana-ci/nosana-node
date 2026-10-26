/** How long a dropped subscription waits before it subscribes again. */
const RESUBSCRIBE_DELAY_MS = 5_000;

/**
 * Hands each notification of an RPC subscription to `onNotification` until
 * `signal` aborts. A websocket that drops ends a @solana/kit subscription
 * with an error, where the old web3.js connection subscribed again by
 * itself: this subscribes again, a moment later, the same way. A
 * notification `onNotification` can't read is passed over.
 */
export async function watch<T>(
  subscribe: (abortSignal: AbortSignal) => Promise<AsyncIterable<T>>,
  onNotification: (notification: T) => void,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const notification of await subscribe(signal)) {
        try {
          onNotification(notification);
        } catch {}
      }
    } catch {
      // dropped, or could not subscribe: subscribed again below
    }
    if (signal.aborted) return;

    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, RESUBSCRIBE_DELAY_MS);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
