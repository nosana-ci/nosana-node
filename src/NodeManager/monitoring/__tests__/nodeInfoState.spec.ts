import { describe, expect, it, vi } from 'vitest';

import { createLoggingProxy } from '@nosana/common';
import { NodeState } from '../state/NodeState.js';

describe('what /node/info says about the node', () => {
  it('reports the wait for SOL and for the registration, with details and history', async () => {
    const nodeState = new NodeState('node');
    let funded!: () => void;
    const balance = createLoggingProxy(
      { waitForSol: vi.fn(() => new Promise<void>((resolve) => (funded = resolve))) },
      'BalanceHandler',
    );
    const waiting = balance.waitForSol();
    let info = nodeState.getNodeInfo();
    expect(info.state).toBe('WAITING_FOR_SOL');
    expect(info.status).toBe('waiting-for-sol');
    expect(info.details).toMatchObject({ node: 'node' });
    expect(info.since).toMatch(/^\d{4}-/);

    funded();
    await waiting;
    info = nodeState.getNodeInfo();
    expect(info.state).toBe('STARTING');
    expect(info.history.map((h) => h.status)).toEqual(['waiting-for-sol', 'sol-funded']);

    const register = createLoggingProxy(
      { register: vi.fn(() => Promise.resolve()) },
      'RegisterHandler',
    );
    const registering = register.register();
    expect(nodeState.getNodeInfo().state).toBe('WAITING_FOR_REGISTRATION');
    await registering;
    expect(nodeState.getNodeInfo().status).toBe('registered');
  });

  it('says when a restart fires', async () => {
    const nodeState = new NodeState('node');
    const node = createLoggingProxy(
      { restartDelay: vi.fn((_seconds: number) => Promise.resolve()) },
      'BasicNode',
    );
    const before = Date.now();
    await node.restartDelay(60);
    const restarting = nodeState
      .getNodeInfo()
      .history.find((h) => h.status === 'node-restarting');
    expect(restarting?.details.delay).toBe('60');
    expect(new Date(restarting!.details.at).getTime()).toBeGreaterThanOrEqual(
      before + 60_000,
    );
    expect(nodeState.getNodeInfo().status).toBe('node-restarted');
  });

  it('keeps the phase while the node pulls images and runs containers in it', () => {
    const nodeState = new NodeState('node');
    nodeState.addState('benchmark-running', {});
    nodeState.addState('pulling-image', { image: 'ollama/ollama' });
    nodeState.addState('running-container-success', {});
    let info = nodeState.getNodeInfo();
    expect(info.state).toBe('BENCHMARKING');
    expect(info.status).toBe('running-container-success');

    nodeState.addState('benchmark-finished', {});
    nodeState.addState('stopping-container', { id: 'job-runtime' });
    expect(nodeState.getNodeInfo().state).toBe('OTHER');

    nodeState.addState('health-check-running', {});
    nodeState.addState('pulling-image', { image: 'vllm/vllm-openai' });
    expect(nodeState.getNodeInfo().state).toBe('HEALTHCHECK');
  });

  it('says when it downloads the market resources', async () => {
    const nodeState = new NodeState('node');
    const node = createLoggingProxy(
      { fetchMarketResources: vi.fn((_market: { address: string }) => Promise.resolve()) },
      'BasicNode',
    );
    nodeState.addState('health-check-running', {});
    const fetching = node.fetchMarketResources({ address: 'Market1' });
    nodeState.addState('pulling-image', { image: 'vllm/vllm-openai' });
    let info = nodeState.getNodeInfo();
    expect(info.state).toBe('DOWNLOADING_RESOURCES');
    expect(info.history.find((h) => h.status === 'downloading-market-resources')?.details.market).toBe('Market1');

    await fetching;
    expect(nodeState.getNodeInfo().status).toBe('downloading-market-resources-success');
  });

  it('is OTHER for steps outside any phase', () => {
    const nodeState = new NodeState('node');
    nodeState.addState('pulling-image', { image: 'nosana/frpc' });
    expect(nodeState.getNodeInfo().state).toBe('OTHER');
  });

  it('keeps one entry for a repeated status, with its latest details', () => {
    const nodeState = new NodeState('node');
    nodeState.addState('queueing-in-market-position', { position: '3', count: '12' });
    const since = nodeState.getNodeInfo().since;
    nodeState.addState('queueing-in-market-position', { position: '2', count: '12' });

    const info = nodeState.getNodeInfo();
    expect(info.history).toHaveLength(1);
    expect(info.history[0]!.details).toMatchObject({ position: '2' });
    expect(info.since).toBe(since);
  });

  it('keeps a download as progress in the current state, not as states of its own', () => {
    const nodeState = new NodeState('node');
    const updates = vi.fn();
    nodeState.addObserver({ update: updates });
    nodeState.addState('job-running', { job: 'Job1' });
    const bar = createLoggingProxy(
      { start: vi.fn(), update: vi.fn(), stop: vi.fn() },
      'ProgressBarReporter',
    );

    bar.start('Pulling image', {}, 500, 0, {});
    for (let i = 1; i <= 100; i++) bar.update(i * 5, { valueFiles: 5 });

    let info = nodeState.getNodeInfo();
    expect(info.state).toBe('RUNNING_JOB');
    expect(info.history).toHaveLength(1);
    expect(info.details.progress).toMatchObject({ desc: 'Pulling image', total: 500, current: 500 });
    expect(updates).toHaveBeenCalledWith(
      'process-bar-update',
      expect.objectContaining({ current: 500 }),
      expect.any(Number),
    );

    bar.stop('Pulling image');
    info = nodeState.getNodeInfo();
    expect(info.details.progress).toBeUndefined();
    expect(info.status).toBe('job-running');
  });
});
