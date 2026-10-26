/** The error an abort ends a wait with: the signal's reason, as an Error. */
export function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(`aborted: ${String(signal.reason ?? 'stopped')}`);
}

/** Waits `ms`, or until `signal` aborts, which rejects. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(abortError(signal!));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Rejects once `signal` aborts, whatever `promise` is still waiting on. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Tries `attempt` up to `attempts` times, `delayMs` apart. A failure
 * `isFinal` says no retry fixes, the last failure, and an abort are thrown.
 */
export async function retry<T>(
  attempt: () => Promise<T>,
  options: {
    attempts: number;
    delayMs: number;
    signal?: AbortSignal;
    isFinal?: (error: unknown) => boolean;
    onFailure?: (error: unknown, tries: number) => void;
  },
): Promise<T> {
  const { attempts, delayMs, signal, isFinal, onFailure } = options;
  for (let tries = 1; ; tries++) {
    if (signal?.aborted) throw abortError(signal);
    try {
      return await attempt();
    } catch (error) {
      if (isFinal?.(error) || signal?.aborted || tries >= attempts) throw error;
      onFailure?.(error, tries);
      await sleep(delayMs, signal);
    }
  }
}
