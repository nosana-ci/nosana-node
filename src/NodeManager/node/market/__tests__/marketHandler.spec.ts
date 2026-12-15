import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NodeMetricsResponse } from '../hostManager.js';
import { HostManager } from '../hostManager.js';
import { MarketHandler } from '../marketHandler.js';
import { NodeNotQualifiedError } from '../../../errors/NodeNotQualifiedError.js';
import type { NodeRepository } from '../../../repository/NodeRepository.js';
import * as sdkModule from '../../../sdk/index.js';
import { randomAddress } from '../../__tests__/kitFakes.js';

/**
 * The market handler on the kit: entering and leaving a market's queue are
 * the jobs program's instructions, sent signed by the node, and the node is
 * queued when its address is in the market's queue.
 */
function makeHandler() {
  const node = randomAddress();
  const market = { address: randomAddress(), queue: [] as string[] };
  const kit = {
    wallet: { address: node },
    jobs: {
      market: vi.fn(async () => market),
      markets: vi.fn(async () => [market]),
      work: vi.fn(async (params: unknown) => ({ ix: 'work', params })),
      stop: vi.fn(async (params: unknown) => ({ ix: 'stop', params })),
    },
    solana: { buildSignAndSend: vi.fn(async () => 'signature') },
  };
  const repository = { setNodeSpecs: vi.fn() };
  const handler = new MarketHandler(
    kit as any,
    {} as any,
    '/data',
    repository as unknown as NodeRepository,
  );
  return { handler, kit, node, market, repository };
}

describe('MarketHandler', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enters the queue with the access key as the work nft', async () => {
    const { handler, kit, market } = makeHandler();
    const key = randomAddress();
    await handler.setMarket(market.address);

    await handler.join(key);

    expect(kit.jobs.work).toHaveBeenCalledWith({ market: market.address, nft: key });
    expect(kit.solana.buildSignAndSend).toHaveBeenCalledWith({
      ix: 'work',
      params: { market: market.address, nft: key },
    });
    expect(handler.isInMarket()).toBe(true);
  });

  it('enters the queue without an nft when the node has no access key', async () => {
    const { handler, kit, market } = makeHandler();
    await handler.setMarket(market.address);

    await handler.join(undefined);

    expect(kit.jobs.work).toHaveBeenCalledWith({ market: market.address });
    expect(kit.solana.buildSignAndSend).toHaveBeenCalledTimes(1);
  });

  it('reports a failed send as a queue it could not join', async () => {
    const { handler, kit, market } = makeHandler();
    await handler.setMarket(market.address);
    kit.solana.buildSignAndSend.mockRejectedValueOnce(new Error('no SOL'));

    await expect(handler.join()).rejects.toThrow('could not join queue: Error: no SOL');
    expect(handler.isInMarket()).toBe(false);
  });

  it('leaves the queue by sending the stop for its market', async () => {
    const { handler, kit, market } = makeHandler();
    await handler.setMarket(market.address);

    await handler.leave();

    expect(kit.jobs.stop).toHaveBeenCalledWith({ market: market.address });
    expect(kit.solana.buildSignAndSend).toHaveBeenCalledWith({
      ix: 'stop',
      params: { market: market.address },
    });
  });

  it('finds the market the node is queued in, and its place there', async () => {
    const { handler, node, market } = makeHandler();
    expect(await handler.checkQueuedInMarket()).toBeUndefined();

    market.queue = [randomAddress(), node, randomAddress()];

    expect(await handler.checkQueuedInMarket()).toBe(market);
    expect(handler.processMarketQueuePosition(market as any, true)).toEqual({
      position: 2,
      count: 3,
    });
  });

  it('resolves a market given as a string to its address', async () => {
    const { handler, kit, market } = makeHandler();

    await handler.check(market.address);

    expect(kit.jobs.market).toHaveBeenCalledWith(market.address);
    await expect(handler.check('not an address')).rejects.toThrow('Error resolving Market');
  });

  it('persists only the public metrics tree from host-manager during request()', async () => {
    const { handler, node, market, repository } = makeHandler();
    const metrics = {
      cpu: { cpu_model: 'AMD EPYC 9654' },
      disk_gb: 800,
      gpu: { devices: [{ name: 'NVIDIA H100' }] },
      network: { country: 'NL', download_mbps: 950 },
    };
    vi.spyOn(HostManager, 'requestMarket').mockResolvedValue({
      status: 'ONBOARDED',
      market: { address: market.address },
    });
    vi.spyOn(HostManager, 'getNodeMetrics').mockResolvedValue({
      nodeAddress: node,
      status: 'ONBOARDED',
      marketAddress: market.address,
      metrics: metrics as unknown as NodeMetricsResponse['metrics'],
      lastUpdatedAt: '2026-12-15T00:00:00Z',
      email: 'operator@example.com',
      discord: 'operator#0001',
      twitter: '@operator',
    });

    await handler.request();

    expect(repository.setNodeSpecs).toHaveBeenCalledTimes(1);
    expect(repository.setNodeSpecs).toHaveBeenCalledWith(metrics);
  });

  it('persists metrics even when the node does not qualify for a market yet', async () => {
    const { handler, node, repository } = makeHandler();
    const metrics = { disk_gb: 20, ram_gb: 8 };
    vi.spyOn(sdkModule, 'nodeAddress').mockReturnValue(node);
    vi.spyOn(HostManager, 'requestMarket').mockResolvedValue({
      status: 'ONBOARDED',
    });
    vi.spyOn(HostManager, 'getNodeMetrics').mockResolvedValue({
      nodeAddress: node,
      status: 'ONBOARDED',
      marketAddress: null,
      metrics: metrics as unknown as NodeMetricsResponse['metrics'],
      lastUpdatedAt: '2026-12-15T00:00:00Z',
    });

    await expect(handler.request()).rejects.toBeInstanceOf(NodeNotQualifiedError);
    expect(repository.setNodeSpecs).toHaveBeenCalledWith(metrics);
  });

  it('leaves stored specs untouched when host-manager metrics are missing or empty', async () => {
    const { handler, market, repository } = makeHandler();
    vi.spyOn(HostManager, 'requestMarket').mockResolvedValue({
      status: 'ONBOARDED',
      market: { address: market.address },
    });
    vi.spyOn(HostManager, 'getNodeMetrics').mockResolvedValue({
      nodeAddress: 'node',
      status: 'ONBOARDED',
      marketAddress: market.address,
      metrics: {} as unknown as NodeMetricsResponse['metrics'],
      lastUpdatedAt: null,
    });

    await handler.request();
    expect(repository.setNodeSpecs).not.toHaveBeenCalled();

    vi.spyOn(HostManager, 'getNodeMetrics').mockRejectedValue(new Error('unreachable'));
    await handler.request();
    expect(repository.setNodeSpecs).not.toHaveBeenCalled();
  });
});
