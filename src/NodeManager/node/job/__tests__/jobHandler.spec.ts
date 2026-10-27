import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobsClient, type Address } from '@nosana/kit';

import { JobHandler } from '../jobHandler.js';
import { fakeSubscription, randomAddress, rpcAccount } from '../../__tests__/kitFakes.js';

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

/** The job's account, as an account notification carries it. */
function jobNotification(owner: Address, state: number, timeout = 300n) {
  const data = JobsClient.getJobAccountEncoder().encode({
    ipfsJob: new Uint8Array(32).fill(1),
    ipfsResult: new Uint8Array(32),
    market: randomAddress(),
    node: randomAddress(),
    payer: randomAddress(),
    price: 10n,
    project: randomAddress(),
    state,
    timeEnd: 0n,
    timeStart: 1_700_000_000n,
    timeout,
  });
  return { value: rpcAccount(data, owner) };
}

describe('JobHandler account subscription', () => {
  let handler: JobHandler;
  let subscription: ReturnType<typeof fakeSubscription<ReturnType<typeof jobNotification>>>;
  let accountNotifications: ReturnType<typeof vi.fn>;
  let events: Record<string, ReturnType<typeof vi.fn>>;
  let job: Address;
  const program = randomAddress();

  beforeEach(async () => {
    subscription = fakeSubscription();
    accountNotifications = vi.fn(() => ({ subscribe: subscription.subscribe }));
    handler = new JobHandler(
      { solana: { rpcSubscriptions: { accountNotifications } } } as any,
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

  it('subscribes to the job’s account', () => {
    expect(accountNotifications).toHaveBeenCalledWith(job, {
      encoding: 'base64',
      commitment: 'confirmed',
    });
  });

  it('passes on the job, its timeout a number, while it runs', async () => {
    subscription.push(jobNotification(program, 1, 600n));

    await vi.waitFor(() => expect(events.changed).toHaveBeenCalled());
    expect(events.changed).toHaveBeenCalledWith(
      expect.objectContaining({ address: job, state: 1, timeout: 600, ipfsResult: null }),
    );
    expect(events.stopped).not.toHaveBeenCalled();
  });

  it('reports a job ended onchain', async () => {
    subscription.push(jobNotification(program, 2));

    await vi.waitFor(() => expect(events.stopped).toHaveBeenCalled());
    expect(events.stopped).toHaveBeenCalledWith(expect.objectContaining({ state: 2 }));
    expect(events.changed).not.toHaveBeenCalled();
    expect((handler as any).finishing).toBe(true);
  });

  it('ends the subscription when it stops listening', () => {
    (handler as any).stopListeningForAccountChanges();

    expect(subscription.signals[0].aborted).toBe(true);
  });
});
