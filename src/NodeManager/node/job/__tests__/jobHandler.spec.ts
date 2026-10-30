import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Address, Job } from '@nosana/kit';

import { JobHandler } from '../jobHandler.js';
import { fakeSubscription, randomAddress } from '../../__tests__/kitFakes.js';

const POLL_INTERVAL = 60000;

describe('JobHandler account polling', () => {
  let get: ReturnType<typeof vi.fn>;
  let handler: JobHandler;
  let events: Record<string, ReturnType<typeof vi.fn>>;
  let job: Address;

  beforeEach(() => {
    vi.useFakeTimers();

    get = vi.fn().mockResolvedValue({ state: 0, timeout: 300 });

    handler = new JobHandler({ jobs: { get } } as any, {} as any, {} as any, {} as any, '/nonexistent');
    job = randomAddress();
    (handler as any).id = job;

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
    get.mockResolvedValue({ state: 2 });

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL);

    expect(events.stopped).toHaveBeenCalledTimes(1);
    expect(events.changed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('passes on a running job so a missed extend is picked up', async () => {
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL);

    // the job as it is onchain, without looking up its run
    expect(get).toHaveBeenCalledWith(job, false);
    expect(events.changed).toHaveBeenCalledWith({ state: 0, timeout: 300 });
    expect(events.stopped).not.toHaveBeenCalled();
  });

  it('keeps polling through an RPC failure', async () => {
    get.mockRejectedValueOnce(new Error('rpc down'));

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL * 2);

    expect(events.changed).toHaveBeenCalledTimes(1);
    expect(events.stopped).not.toHaveBeenCalled();
  });
});

/** The job, as the kit's watch hands it over. */
const jobChange = (address: Address, state: number, timeout = 300): Job =>
  ({ address, state, timeout, ipfsResult: null } as Job);

describe('JobHandler account subscription', () => {
  let handler: JobHandler;
  let subscription: ReturnType<typeof fakeSubscription<Job>>;
  let watch: ReturnType<typeof vi.fn>;
  let get: ReturnType<typeof vi.fn<(job: string, running: boolean) => Promise<unknown>>>;
  let events: Record<string, ReturnType<typeof vi.fn>>;
  let job: Address;

  beforeEach(async () => {
    subscription = fakeSubscription();
    watch = vi.fn((_addr: Address, options: { abortSignal: AbortSignal }) =>
      subscription.subscribe(options),
    );
    // the job is read once subscribed: an RPC down leaves that to the notifications
    get = vi.fn(async () => {
      throw new Error('RPC down');
    });
    handler = new JobHandler(
      { jobs: { get, watch } } as any,
      {} as any,
      {} as any,
      {} as any,
      '/nonexistent',
    );
    job = randomAddress();
    (handler as any).id = job;

    events = { stopped: vi.fn(), changed: vi.fn() };
    for (const [event, listener] of Object.entries(events)) {
      handler.accountEmitter.on(event, listener);
    }

    (handler as any).listenForAccountChanges();
    await vi.waitFor(() => expect(subscription.subscribe).toHaveBeenCalled());
  });

  afterEach(() => {
    (handler as any).stopListeningForAccountChanges();
  });

  it('watches the job', () => {
    expect(watch).toHaveBeenCalledWith(job, { abortSignal: expect.any(AbortSignal) });
  });

  it('passes on the job while it runs', async () => {
    subscription.push(jobChange(job, 1, 600));

    await vi.waitFor(() => expect(events.changed).toHaveBeenCalled());
    expect(events.changed).toHaveBeenCalledWith(
      expect.objectContaining({ address: job, state: 1, timeout: 600, ipfsResult: null }),
    );
    expect(events.stopped).not.toHaveBeenCalled();
  });

  it('reports a job ended onchain', async () => {
    subscription.push(jobChange(job, 2));

    await vi.waitFor(() => expect(events.stopped).toHaveBeenCalled());
    expect(events.stopped).toHaveBeenCalledWith(expect.objectContaining({ state: 2 }));
    expect(events.changed).not.toHaveBeenCalled();
    expect((handler as any).finishing).toBe(true);
  });

  it('ends the subscription when it stops listening', () => {
    (handler as any).stopListeningForAccountChanges();

    expect(subscription.signals[0].aborted).toBe(true);
  });

  it('reads the job once subscribed', async () => {
    (handler as any).stopListeningForAccountChanges();
    get.mockResolvedValue({ address: job, state: 1 });

    (handler as any).listenForAccountChanges();
    await vi.waitFor(() =>
      expect(events.changed).toHaveBeenCalledWith(
        expect.objectContaining({ address: job, state: 1 }),
      ),
    );
    expect(get).toHaveBeenCalledWith(job, false);
    expect(events.stopped).not.toHaveBeenCalled();
  });

  it('reports a job that ended before it was subscribed', async () => {
    (handler as any).stopListeningForAccountChanges();
    get.mockResolvedValue({ address: job, state: 2 });

    (handler as any).listenForAccountChanges();
    await vi.waitFor(() =>
      expect(events.stopped).toHaveBeenCalledWith(expect.objectContaining({ state: 2 })),
    );
    expect(events.changed).not.toHaveBeenCalled();
    expect((handler as any).finishing).toBe(true);
  });
});
