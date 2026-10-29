import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run } from '@nosana/kit';

import { RunHandler } from '../runHandler.js';
import { fakeSubscription, randomAddress } from '../../__tests__/kitFakes.js';

const NODE = randomAddress();

/**
 * The run the node holds, read from the chain: an RPC lagging behind can
 * still answer the run of a job the node already submitted, which the node
 * must not take for a job to run again.
 */
const run = (job: string) => ({
  address: randomAddress(),
  job,
  node: NODE,
  payer: randomAddress(),
  state: 0,
  time: 1_700_000_000,
});

function handlerWith(runs: unknown[], finishedJob?: string) {
  const subscription = fakeSubscription<Run>();
  const watchRuns = vi.fn((_filters: unknown, options: { abortSignal: AbortSignal }) =>
    subscription.subscribe(options),
  );
  const kit = {
    wallet: { address: NODE },
    jobs: { runs: vi.fn(async () => runs), watchRuns },
  };
  const handler = new RunHandler(kit as any, { getFinishedJob: () => finishedJob });
  return { handler, kit, subscription, watchRuns };
}

describe('RunHandler.checkRun', () => {
  it('answers the node’s run', async () => {
    const live = run('job-1');
    const { handler, kit } = handlerWith([live]);

    expect(await handler.checkRun()).toBe(live);
    expect(kit.jobs.runs).toHaveBeenCalledWith({ node: NODE });
  });

  it('passes over the run of the job the node last submitted', async () => {
    const { handler } = handlerWith([run('job-1')], 'job-1');

    expect(await handler.checkRun()).toBeUndefined();
    expect(handler.getRun()).toBeUndefined();
  });

  it('still answers another run beside it', async () => {
    const next = run('job-2');

    expect(await handlerWith([run('job-1'), next], 'job-1').handler.checkRun()).toBe(next);
  });
});

/**
 * Waiting for a run: the node watches the run accounts made for it, beside
 * reading them every five minutes.
 */
describe('RunHandler.startRunMonitoring', () => {
  let handler: RunHandler | undefined;

  afterEach(() => {
    handler?.stopRunMonitoring();
    handler = undefined;
    vi.useRealTimers();
  });

  it('watches the run accounts of this node alone', async () => {
    const fake = handlerWith([]);
    handler = fake.handler;

    void handler.startRunMonitoring(async () => true);
    await vi.waitFor(() => expect(fake.subscription.subscribe).toHaveBeenCalled());

    expect(fake.watchRuns).toHaveBeenCalledWith(
      { node: NODE },
      { abortSignal: expect.any(AbortSignal) },
    );
  });

  it('answers the run a notification carries', async () => {
    const fake = handlerWith([]);
    handler = fake.handler;
    const job = randomAddress();

    const monitoring = handler.startRunMonitoring(async () => true);
    await vi.waitFor(() => expect(fake.subscription.subscribe).toHaveBeenCalled());
    const made = run(job);
    fake.subscription.push(made);

    expect(await monitoring).toBe(made);
    expect(handler.getRun()).toBe(made);
  });

  it('passes over the run of the job the node last submitted', async () => {
    const finished = randomAddress();
    const fake = handlerWith([], finished);
    handler = fake.handler;
    const next = randomAddress();

    const monitoring = handler.startRunMonitoring(async () => true);
    await vi.waitFor(() => expect(fake.subscription.subscribe).toHaveBeenCalled());
    fake.subscription.push(run(finished));
    fake.subscription.push(run(next));

    expect((await monitoring).job).toBe(next);
  });

  it('ends the subscription when monitoring stops', async () => {
    const fake = handlerWith([]);
    handler = fake.handler;

    void handler.startRunMonitoring(async () => true);
    await vi.waitFor(() => expect(fake.subscription.subscribe).toHaveBeenCalled());
    handler.stopRunMonitoring();

    expect(fake.subscription.signals[0].aborted).toBe(true);
  });

  it('reads the node’s runs once subscribed again, for a run made meanwhile', async () => {
    vi.useFakeTimers();
    const fake = handlerWith([]);
    handler = fake.handler;

    const monitoring = handler.startRunMonitoring(async () => true);
    await vi.waitFor(() => expect(fake.subscription.subscribe).toHaveBeenCalledTimes(1));
    const live = run('job-1');
    fake.kit.jobs.runs.mockResolvedValue([live]);
    fake.subscription.drop();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.subscription.subscribe).toHaveBeenCalledTimes(2);
    expect(await monitoring).toBe(live);
    expect(handler.getRun()).toBe(live);
  });
});
