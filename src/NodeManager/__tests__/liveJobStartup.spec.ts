import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * NodeManager.start against a stand-in node: a node restarted mid-job takes
 * the job over without requesting a market, so the host manager never gets
 * the chance to answer with a benchmark that would run next to the job.
 */
const fake = vi.hoisted(() => ({ node: undefined as any }));

vi.mock('../node/Node.js', () => ({
  BasicNode: class {
    constructor() {
      return fake.node;
    }
  },
}));
vi.mock('../node/api/ApiHandler.js', () => ({ ApiHandler: class {} }));
vi.mock('../monitoring/state/NodeState.js', () => ({ state: () => ({ clear() {} }) }));
vi.mock('../monitoring/streaming/StateStreamer.js', () => ({ stateStreaming: () => ({ clear() {} }) }));
vi.mock('../monitoring/log/NodeLog.js', () => ({ log: () => ({}) }));
vi.mock('../monitoring/streaming/LogStreamer.js', () => ({ logStreaming: () => ({ clear() {} }) }));
vi.mock('../monitoring/log/console/ConsoleLogger.js', () => ({ consoleLogging: () => ({}) }));
vi.mock('../../version/index.js', () => ({ validateCLIVersion: async () => {} }));
vi.mock('../../version/updateWatcher.js', () => ({ updateWatcher: { start() {} } }));
vi.mock('../checkForMaintenance.js', () => ({ checkForMaintenance: async () => {} }));
vi.mock('../monitoring/ping/PingHandler.js', () => ({ ping: async () => {} }));
vi.mock('../utils/wslCheck.js', () => ({ checkWSLStatus: () => {} }));
vi.mock('../monitoring/reportError.js', () => ({ reportError: async () => {} }));
vi.mock('../monitoring/reportPodmanDiagnostics.js', () => ({ reportPodmanDiagnostics: () => {} }));

import NodeManager from '../index.js';

const MARKET = { address: { toString: () => 'market-address' } };

function makeNode(liveJob: string | undefined) {
  return {
    api: () => ({}),
    getSystemEnvironment: () => 'host',
    liveJob: vi.fn(async () => liveJob),
    requestMarket: vi.fn(async () => MARKET),
    healthcheck: vi.fn(async () => true),
    setup: vi.fn(async () => {}),
    fetchMarketResources: vi.fn(async () => {}),
    pullJobRuntimeImage: vi.fn(async () => {}),
    isApiActive: vi.fn(async () => true),
    pending: vi.fn(async () => !!liveJob),
    queue: vi.fn(async () => {}),
    monitorMarket: vi.fn(() => new Promise(() => {})),
    run: vi.fn(async () => {}),
    shouldShutdownAfterJob: () => false,
  };
}

async function startOnce(marketArg?: string) {
  const manager = new NodeManager({ config: '/tmp/nosana-test' });
  vi.spyOn(manager, 'restart').mockResolvedValue(undefined);
  await manager.start(marketArg);
}

describe('NodeManager.start with a live job', () => {
  beforeEach(() => {
    fake.node = undefined;
  });

  it('takes the job over without requesting a market', async () => {
    fake.node = makeNode('live-job');
    await startOnce();

    expect(fake.node.requestMarket).not.toHaveBeenCalled();
    expect(fake.node.fetchMarketResources).not.toHaveBeenCalled();
    expect(fake.node.setup).toHaveBeenCalledWith('live-job');
    expect(fake.node.queue).not.toHaveBeenCalled();
    expect(fake.node.run).toHaveBeenCalled();
  });

  it('still resyncs and sweeps, sparing the job, when a market is passed', async () => {
    fake.node = makeNode('live-job');
    await startOnce('market-arg');

    expect(fake.node.requestMarket).not.toHaveBeenCalled();
    expect(fake.node.setup).toHaveBeenCalledWith('live-job');
    expect(fake.node.queue).not.toHaveBeenCalled();
  });
});

describe('NodeManager.start without a live job', () => {
  it('requests a market, sets up and queues in it', async () => {
    fake.node = makeNode(undefined);
    await startOnce();

    expect(fake.node.requestMarket).toHaveBeenCalledOnce();
    expect(fake.node.setup).toHaveBeenCalledWith(undefined);
    expect(fake.node.fetchMarketResources).toHaveBeenCalledWith(MARKET);
    expect(fake.node.queue).toHaveBeenCalledWith('market-address');
  });

  it('pulls the job runtime image before requesting the market, whose benchmark needs it', async () => {
    fake.node = makeNode(undefined);
    await startOnce();

    expect(fake.node.pullJobRuntimeImage.mock.invocationCallOrder[0]).toBeLessThan(
      fake.node.requestMarket.mock.invocationCallOrder[0],
    );
  });

  it('skips the market request and setup when a market is passed, as before', async () => {
    fake.node = makeNode(undefined);
    await startOnce('market-arg');

    expect(fake.node.requestMarket).not.toHaveBeenCalled();
    expect(fake.node.setup).not.toHaveBeenCalled();
    expect(fake.node.fetchMarketResources).not.toHaveBeenCalled();
    expect(fake.node.queue).toHaveBeenCalledWith('market-arg');
  });
});
