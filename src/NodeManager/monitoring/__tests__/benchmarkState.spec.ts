import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';

import { createLoggingProxy } from '../proxy/loggingProxy.js';
import { NodeState } from '../state/NodeState.js';

/** Lets the test hold the benchmark mid-run, as the 15-20 minute GPU load does. */
let releaseBenchmark: () => void;

vi.mock('../../node/task/TaskManager.js', () => ({
  OperationProgressStatuses: { FINISHED: 'finished' },
  default: class TaskManager {
    private events = new EventEmitter();
    getEventsEmitter() {
      return this.events;
    }
    getOperationsStatus() {
      return {};
    }
    bootstrap = vi.fn();
    start() {
      return new Promise<void>((resolve) => (releaseBenchmark = resolve));
    }
  },
}));

vi.mock('../../node/market/hostManager.js', () => ({
  HostManager: { submitBenchmarkResults: vi.fn() },
}));

const { Benchmark } = await import('../../node/market/benchmark.js');

/**
 * Replays a job ending and host-manager asking for a benchmark on the next
 * request-market, through the real logging proxy and NodeState, and reads
 * the category `/node/info` would serve.
 */
describe('node state across a post-job benchmark', () => {
  it('reports benchmarking, not restarting, while the benchmark runs', async () => {
    const nodeState = new NodeState('node');
    const node = createLoggingProxy(
      { restartDelay: vi.fn(async (_seconds: number) => undefined) },
      'BasicNode',
    );

    await node.restartDelay(10);
    expect(nodeState.getNodeInfo().state).toBe('RESTARTING');

    const benchmark = new Benchmark(
      'benchmark-id',
      { ops: [] } as any,
      {
        solana: { wallet: { publicKey: { toString: () => 'node' } } },
      } as any,
      {} as any,
      {
        getFlow: () => ({ state: { errors: [] } }),
        deleteflow: vi.fn(),
      } as any,
    );

    const running = benchmark.run();
    await vi.waitFor(() => expect(releaseBenchmark).toBeTypeOf('function'));

    expect(nodeState.getNodeInfo().state).toBe('BENCHMARKING');

    releaseBenchmark();
    await running;

    expect(nodeState.getNodeInfo().state).toBe('OTHER');
  });
});
