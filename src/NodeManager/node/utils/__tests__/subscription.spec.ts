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

  it('runs onSubscribed after each subscription', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const subscribe = vi
      .fn()
      .mockResolvedValueOnce(dropping([1]))
      .mockResolvedValue(dropping([2]));
    const onSubscribed = vi.fn();

    const watching = watch(subscribe, vi.fn(), controller.signal, onSubscribed);
    await vi.advanceTimersByTimeAsync(0);
    expect(onSubscribed).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(onSubscribed).toHaveBeenCalledTimes(2);

    controller.abort();
    await watching;
  });

  it('keeps watching when onSubscribed fails', async () => {
    const controller = new AbortController();
    const seen: number[] = [];

    const watching = watch(
      vi.fn().mockResolvedValue(dropping([1])),
      (n: number) => {
        seen.push(n);
        controller.abort();
      },
      controller.signal,
      async () => {
        throw new Error('RPC down');
      },
    );

    await watching;
    expect(seen).toEqual([1]);
  });

  it('gives up on a subscription that does not come up in time, and tries again', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const subscribe = vi
      .fn()
      .mockImplementationOnce(
        (signal: AbortSignal) =>
          new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
      )
      .mockResolvedValue(dropping([1]));
    const seen: number[] = [];

    const watching = watch(subscribe, (n: number) => seen.push(n), controller.signal);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe.mock.calls[0][0].aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([1]);

    controller.abort();
    await watching;
  });
});
