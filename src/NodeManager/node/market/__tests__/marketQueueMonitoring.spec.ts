import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MarketHandler } from '../marketHandler.js';
import type { NodeRepository } from '../../../repository/NodeRepository.js';
import { randomAddress } from '../../__tests__/kitFakes.js';

/**
 * The market queue monitor checks once, then every minute. A stop that comes
 * while the first check is out (the callback's own, when the node is not
 * queued) must leave nothing running.
 */
function makeHandler() {
  const kit = { wallet: { address: randomAddress() } };
  const repository = { setNodeSpecs: vi.fn() };
  const handler = new MarketHandler(
    kit as any,
    {} as any,
    '/data',
    repository as unknown as NodeRepository,
  );
  const check = vi.spyOn(handler, 'checkQueuedInMarket').mockResolvedValue(undefined);
  return { handler, check };
}

describe('market queue monitoring', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('checks again every minute until stopped', async () => {
    const { handler, check } = makeHandler();
    const seen = vi.fn();

    await handler.startMarketQueueMonitoring(seen);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(2);

    handler.stopMarketQueueMonitoring();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves nothing running when the first check’s callback stops it', async () => {
    const { handler } = makeHandler();

    await handler.startMarketQueueMonitoring(() => handler.stopMarketQueueMonitoring());

    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves nothing running when stopped while the first check is out', async () => {
    const { handler, check } = makeHandler();
    let answer: (market: undefined) => void = () => undefined;
    check.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    const started = handler.startMarketQueueMonitoring(vi.fn());
    handler.stopMarketQueueMonitoring();
    answer(undefined);
    await started;

    expect(vi.getTimerCount()).toBe(0);
  });
});
