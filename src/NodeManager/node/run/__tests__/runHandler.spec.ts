import { afterEach, describe, expect, it, vi } from 'vitest';
import { JobsClient, type Address } from '@nosana/kit';
import { getBase58Decoder } from '@solana/kit';

import { RunHandler } from '../runHandler.js';
import { fakeSubscription, randomAddress, rpcAccount } from '../../__tests__/kitFakes.js';

const NODE = randomAddress();
const PROGRAM = randomAddress();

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

/** A run account made for the node, as a program notification carries it. */
function runNotification(job: Address, time = 1_700_000_000n) {
  const data = JobsClient.getRunAccountEncoder().encode({
    job,
    node: NODE,
    payer: randomAddress(),
    state: 0,
    time,
  });
  return { value: { pubkey: randomAddress(), account: rpcAccount(data, PROGRAM) } };
}

function handlerWith(runs: unknown[], finishedJob?: string) {
  const subscription = fakeSubscription<ReturnType<typeof runNotification>>();
  const programNotifications = vi.fn(() => ({ subscribe: subscription.subscribe }));
  const kit = {
    wallet: { address: NODE },
    config: { programs: { jobsAddress: PROGRAM } },
    jobs: { runs: vi.fn(async () => runs) },
    solana: { rpcSubscriptions: { programNotifications } },
  };
  const handler = new RunHandler(kit as any, { getFinishedJob: () => finishedJob });
  return { handler, kit, subscription, programNotifications };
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
 * Waiting for a run: the node subscribes to the run accounts made for it,
 * beside reading them every five minutes.
 */
describe('RunHandler.startRunMonitoring', () => {
  let handler: RunHandler | undefined;

  afterEach(() => {
    handler?.stopRunMonitoring();
    handler = undefined;
  });

  it('subscribes to the run accounts of this node alone', async () => {
    const fake = handlerWith([]);
    handler = fake.handler;

    void handler.startRunMonitoring(async () => true);
    await vi.waitFor(() => expect(fake.subscription.subscribe).toHaveBeenCalled());

    expect(fake.programNotifications).toHaveBeenCalledWith(PROGRAM, {
      encoding: 'base64',
      commitment: 'confirmed',
      filters: [
        {
          memcmp: {
            offset: 0n,
            bytes: getBase58Decoder().decode(JobsClient.RUN_ACCOUNT_DISCRIMINATOR),
            encoding: 'base58',
          },
        },
        { memcmp: { offset: 40n, bytes: NODE, encoding: 'base58' } },
      ],
    });
  });

  it('answers the run a notification carries', async () => {
    const fake = handlerWith([]);
    handler = fake.handler;
    const job = randomAddress();

    const monitoring = handler.startRunMonitoring(async () => true);
    await vi.waitFor(() => expect(fake.subscription.subscribe).toHaveBeenCalled());
    const notification = runNotification(job);
    fake.subscription.push(notification);

    const found = await monitoring;
    expect(found).toEqual({
      address: notification.value.pubkey,
      job,
      node: NODE,
      payer: expect.any(String),
      state: 0,
      time: 1_700_000_000,
    });
    expect(handler.getRun()).toBe(found);
  });

  it('passes over the run of the job the node last submitted', async () => {
    const finished = randomAddress();
    const fake = handlerWith([], finished);
    handler = fake.handler;
    const next = randomAddress();

    const monitoring = handler.startRunMonitoring(async () => true);
    await vi.waitFor(() => expect(fake.subscription.subscribe).toHaveBeenCalled());
    fake.subscription.push(runNotification(finished));
    fake.subscription.push(runNotification(next));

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
});
