import { describe, expect, it, vi } from 'vitest';

import { createLoggingProxy } from '../proxy/loggingProxy.js';
import { NodeState } from '../state/NodeState.js';

describe('node state during a benchmark', () => {
  it('reports benchmarking while the benchmark runs', async () => {
    const nodeState = new NodeState('node');
    let release!: () => void;
    const benchmark = createLoggingProxy(
      { start: vi.fn(() => new Promise<void>((resolve) => (release = resolve))) },
      'BenchmarkTaskManager',
    );

    const running = benchmark.start();
    expect(nodeState.getNodeInfo().state).toBe('BENCHMARKING');

    release();
    await running;
    expect(nodeState.getNodeInfo().state).not.toBe('BENCHMARKING');
  });
});
