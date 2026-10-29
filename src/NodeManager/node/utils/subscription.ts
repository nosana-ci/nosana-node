/** How long a dropped subscription waits before it subscribes again. */
const RESUBSCRIBE_DELAY_MS = 5_000;
/** How long a subscription is given to come up before it is tried again. */
const SUBSCRIBE_TIMEOUT_MS = 30_000;

/**
 * Hands each notification of an RPC subscription to `onNotification` until
 * `signal` aborts. A websocket that drops ends a @solana/kit subscription
 * with an error, where the old web3.js connection subscribed again by
 * itself: this subscribes again, a moment later, the same way, and gives up
 * on a subscription that does not come up in time, to try again. Whatever
 * happened onchain while there was no subscription went unseen, so
 * `onSubscribed` runs after each subscription, for the caller to read the
 * chain; what it throws is passed over, like a notification `onNotification`
 * can't read.
 */
export async function watch<T>(
  subscribe: (abortSignal: AbortSignal) => Promise<AsyncIterable<T>>,
  onNotification: (notification: T) => void,
  signal: AbortSignal,
  onSubscribed?: () => unknown,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const notifications = await subscribeInTime(subscribe, signal);
      void Promise.resolve()
        .then(onSubscribed)
        .catch(() => undefined);
      for await (const notification of notifications) {
        try {
          onNotification(notification);
        } catch {
          // a notification the caller can't read
        }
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

/** The subscription, unless it takes longer than SUBSCRIBE_TIMEOUT_MS. */
async function subscribeInTime<T>(
  subscribe: (abortSignal: AbortSignal) => Promise<AsyncIterable<T>>,
  signal: AbortSignal,
): Promise<AsyncIterable<T>> {
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new Error('the subscription did not come up in time')),
    SUBSCRIBE_TIMEOUT_MS,
  );
  try {
    return await subscribe(AbortSignal.any([signal, timeout.signal]));
  } finally {
    clearTimeout(timer);
  }
}
