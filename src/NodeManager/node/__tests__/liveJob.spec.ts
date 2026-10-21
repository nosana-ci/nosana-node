import { afterEach, describe, expect, it, vi } from 'vitest';

import { BasicNode } from '../Node.js';

/**
 * Whether the node still holds a run, read before it requests a market: a
 * read that fails must not pass for "no run", or a benchmark could run next
 * to the job.
 */
function nodeWith(checkRun: () => Promise<unknown>) {
  const node = Object.create(BasicNode.prototype) as BasicNode;
  (node as any).runHandler = { checkRun: vi.fn(checkRun) };
  return node;
}

describe('BasicNode.liveJob', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers the job of the run the node holds, and nothing without one', async () => {
    const run = { account: { job: { toString: () => 'job-1' } } };

    expect(await nodeWith(async () => run).liveJob()).toBe('job-1');
    expect(await nodeWith(async () => undefined).liveJob()).toBeUndefined();
  });

  it('reads the run again after a failed read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const run = { account: { job: { toString: () => 'job-1' } } };
    let calls = 0;
    const node = nodeWith(async () => {
      if (++calls === 1) throw new Error('rpc down');
      return run;
    });

    const live = node.liveJob();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await live).toBe('job-1');
  });

  it('throws once the run still can’t be read, rather than answer no run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const node = nodeWith(async () => {
      throw new Error('rpc down');
    });

    const live = node.liveJob().catch((error) => error);
    await vi.advanceTimersByTimeAsync(10_000);

    expect((await live).message).toBe('rpc down');
    expect((node as any).runHandler.checkRun).toHaveBeenCalledTimes(3);
  });
});
