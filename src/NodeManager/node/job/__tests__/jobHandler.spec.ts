import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';

import { JobHandler } from '../jobHandler.js';

const POLL_INTERVAL = 60000;

describe('JobHandler account polling', () => {
  let fetch: ReturnType<typeof vi.fn>;
  let handler: JobHandler;
  let events: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.useFakeTimers();

    fetch = vi.fn().mockResolvedValue({ state: 0 });

    handler = new JobHandler(
      { jobs: { jobs: { account: { jobAccount: { fetch } } } } } as any,
      {} as any,
      {} as any,
      '/nonexistent',
    );
    (handler as any).id = PublicKey.unique().toString();

    events = { stopped: vi.fn(), changed: vi.fn() };
    for (const [event, listener] of Object.entries(events)) {
      handler.accountEmitter.on(event, listener);
    }

    (handler as any).pollForAccountChanges();
  });

  afterEach(() => {
    (handler as any).stopListeningForAccountChanges();
    vi.useRealTimers();
  });

  it('reports a job ended onchain that the subscription missed', async () => {
    fetch.mockResolvedValue({ state: 2 });

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL);

    expect(events.stopped).toHaveBeenCalledTimes(1);
    expect(events.changed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('passes on a running job so a missed extend is picked up', async () => {
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL);

    expect(events.changed).toHaveBeenCalledWith({ state: 0 });
    expect(events.stopped).not.toHaveBeenCalled();
  });

  it('keeps polling through an RPC failure', async () => {
    fetch.mockRejectedValueOnce(new Error('rpc down'));

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL * 2);

    expect(events.changed).toHaveBeenCalledTimes(1);
    expect(events.stopped).not.toHaveBeenCalled();
  });
});
