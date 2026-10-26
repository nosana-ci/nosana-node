import { afterEach, describe, expect, it, vi } from 'vitest';

import { watch } from '../subscription.js';

/** A subscription that hands over `notifications` and then drops. */
const dropping = (notifications: number[]) => ({
  async *[Symbol.asyncIterator]() {
    yield* notifications;
    throw new Error('websocket closed');
  },
});

describe('watch', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('subscribes again a moment after the subscription drops', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const subscribe = vi
      .fn()
      .mockResolvedValueOnce(dropping([1]))
      .mockResolvedValue(dropping([2]));
    const seen: number[] = [];

    const watching = watch(subscribe, (n: number) => seen.push(n), controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([1]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([1, 2]);

    controller.abort();
    await watching;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it('passes over a notification it can’t read', async () => {
    const controller = new AbortController();
    const seen: number[] = [];

    const watching = watch(
      vi.fn().mockResolvedValue(dropping([1, 2])),
      (n: number) => {
        if (n === 1) throw new Error('not a run account');
        seen.push(n);
        controller.abort();
      },
      controller.signal,
    );

    await watching;
    expect(seen).toEqual([2]);
  });
});
