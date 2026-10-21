import { describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';

import { RunHandler } from '../runHandler.js';

/**
 * The run the node holds, read from the chain: an RPC lagging behind can
 * still answer the run of a job the node already submitted, which the node
 * must not take for a job to run again.
 */
const run = (job: string) => ({
  publicKey: PublicKey.unique(),
  account: { job: { toString: () => job } },
});

function handlerWith(runs: unknown[], finishedJob?: string) {
  const sdk = {
    solana: { provider: { wallet: { publicKey: PublicKey.unique() } } },
    jobs: { getRuns: vi.fn(async () => runs) },
  };
  return new RunHandler(sdk as any, { getFinishedJob: () => finishedJob });
}

describe('RunHandler.checkRun', () => {
  it('answers the node’s run', async () => {
    const live = run('job-1');

    expect(await handlerWith([live]).checkRun()).toBe(live);
  });

  it('passes over the run of the job the node last submitted', async () => {
    const handler = handlerWith([run('job-1')], 'job-1');

    expect(await handler.checkRun()).toBeUndefined();
    expect(handler.getRun()).toBeUndefined();
  });

  it('still answers another run beside it', async () => {
    const next = run('job-2');

    expect(await handlerWith([run('job-1'), next], 'job-1').checkRun()).toBe(next);
  });
});
