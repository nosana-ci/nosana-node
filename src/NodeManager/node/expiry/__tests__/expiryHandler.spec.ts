import EventEmitter from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExpiryHandler } from '../expiryHandler.js';

const NOW = 1_700_000_000;

/**
 * A job runs out its timeout from its run's start, both in seconds as the
 * kit reads them; an extend onchain moves the end out.
 */
describe('ExpiryHandler', () => {
  let handler: ExpiryHandler;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    handler = new ExpiryHandler();
  });

  afterEach(() => {
    handler.stop();
    vi.useRealTimers();
  });

  it('tells a job past its timeout from one still running', () => {
    expect(handler.expired({ time: NOW - 600 } as any, { timeout: 300 } as any)).toBe(true);
    expect(handler.expired({ time: NOW - 100 } as any, { timeout: 300 } as any)).toBe(false);
  });

  it('expires the job at its end, moved out by an extend', async () => {
    const accountEmitter = new EventEmitter();
    const onExpire = vi.fn(async () => undefined);

    const end = handler.init({ time: NOW } as any, { timeout: 300 } as any, accountEmitter, onExpire);
    expect(end).toBe((NOW + 300) * 1000);

    accountEmitter.emit('changed', { timeout: 600 });
    expect(handler.expiryEndTime).toBe((NOW + 600) * 1000);

    await vi.advanceTimersByTimeAsync(300 * 1000);
    expect(onExpire).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300 * 1000);
    expect(onExpire).toHaveBeenCalledOnce();
  });
});
