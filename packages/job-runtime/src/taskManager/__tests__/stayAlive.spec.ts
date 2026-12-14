import { describe, expect, it, vi } from 'vitest';
import EventEmitter from 'events';
import type { Flow, JobDefinition, Operation, OperationType } from '@nosana/kit';

import TaskManager, { StopReasons } from '../TaskManager.js';
import type { OrchestrationProvider } from '../ports/index.js';
import { createInitialFlow } from '../helpers/createInitialFlow.js';
import { MemoryFlowRepository } from './MemoryFlowRepository.js';
import { configureJobRuntime } from '../runtimeConfig.js';

configureJobRuntime({
  frpsServerAddress: 'test.frp.server.com',
  version: '0.0.0-test',
});

const TEST_JOB_ID = 'stay-alive-job';
const TEST_PROJECT = 'test-project';
const TEST_CONTEXT = { host: 'test-node-address' };

function createJobDefinition(
  ops: JobDefinition['ops'],
  stay_alive?: boolean,
): JobDefinition {
  return {
    version: '0.1',
    type: 'container',
    ...(stay_alive !== undefined ? { stay_alive } : {}),
    ops,
  };
}

function createRunOp(id: string, group?: string): Operation<'container/run'> {
  return {
    type: 'container/run',
    id,
    args: {
      image: 'test-image:latest',
      cmd: 'echo test',
    },
    ...(group ? { execution: { group } } : {}),
  } as Operation<'container/run'>;
}

function createProvider(
  exitCodes: Record<string, number> = {},
  erroringOps: string[] = [],
): OrchestrationProvider {
  return {
    runTaskManagerOperation: vi.fn(
      async (
        _flow: Flow,
        op: Operation<OperationType>,
        _controller: AbortController,
        emitter: EventEmitter,
      ) => {
        emitter.emit('start');
        if (erroringOps.includes(op.id)) {
          emitter.emit('error', new Error('container crashed'));
        } else {
          emitter.emit('exit', { exitCode: exitCodes[op.id] ?? 0 });
        }
        emitter.emit('end');
      },
    ),
    stopTaskManagerOperation: vi.fn(async () => undefined),
  } as unknown as OrchestrationProvider;
}

async function flushTicks(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe('TaskManager stay_alive', () => {
  it('stays alive after all ops succeed and finalizes cleanly when stopped', async () => {
    const provider = createProvider();
    const repository = new MemoryFlowRepository();
    const manager = new TaskManager(
      provider,
      repository,
      TEST_JOB_ID,
      TEST_PROJECT,
      TEST_CONTEXT,
      createJobDefinition([createRunOp('op-1'), createRunOp('op-2')], true),
    );
    manager.bootstrap();

    let resolved = false;
    const running = manager.start().then(() => {
      resolved = true;
    });

    await flushTicks();
    expect(resolved).toBe(false);
    expect(manager.getCurrentGroup()).toBeUndefined();
    expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
      status: 'running',
      endTime: null,
    });
    expect(
      repository.getFlowState(TEST_JOB_ID).opStates.map((op) => op.status),
    ).toEqual(['success', 'success']);

    await manager.stop(StopReasons.EXPIRED);
    await running;

    expect(resolved).toBe(true);
    expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
      status: 'success',
      endTime: expect.any(Number),
    });
    expect(provider.stopTaskManagerOperation).toHaveBeenCalledTimes(2);
  });

  it('stays alive after an op fails and stamps failed when later stopped', async () => {
    const provider = createProvider({ 'op-1': 1 });
    const repository = new MemoryFlowRepository();
    const manager = new TaskManager(
      provider,
      repository,
      TEST_JOB_ID,
      TEST_PROJECT,
      TEST_CONTEXT,
      createJobDefinition([createRunOp('op-1')], true),
    );
    manager.bootstrap();

    let resolved = false;
    const running = manager.start().then(() => {
      resolved = true;
    });

    await flushTicks();
    expect(resolved).toBe(false);
    expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
      status: 'running',
      endTime: null,
    });
    expect(repository.getFlowState(TEST_JOB_ID).opStates[0].status).toBe(
      'failed',
    );

    await manager.stop(StopReasons.STOPPED);
    await running;

    expect(resolved).toBe(true);
    expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
      status: 'failed',
      endTime: expect.any(Number),
    });
  });

  it('stays alive after an op errors and stamps failed when later stopped', async () => {
    const provider = createProvider({}, ['op-1']);
    const repository = new MemoryFlowRepository();
    const manager = new TaskManager(
      provider,
      repository,
      TEST_JOB_ID,
      TEST_PROJECT,
      TEST_CONTEXT,
      createJobDefinition([createRunOp('op-1')], true),
    );
    manager.bootstrap();

    let resolved = false;
    const running = manager.start().then(() => {
      resolved = true;
    });

    await flushTicks();
    expect(resolved).toBe(false);
    expect(repository.getFlowState(TEST_JOB_ID).endTime).toBeNull();

    await manager.stop(StopReasons.STOPPED);
    await running;

    expect(resolved).toBe(true);
    expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
      status: 'failed',
      endTime: expect.any(Number),
    });
  });

  it('stays alive with empty ops [] as a pure reserve node', async () => {
    const provider = createProvider();
    const repository = new MemoryFlowRepository();
    const manager = new TaskManager(
      provider,
      repository,
      TEST_JOB_ID,
      TEST_PROJECT,
      TEST_CONTEXT,
      createJobDefinition([], true),
    );
    manager.bootstrap();

    let resolved = false;
    const running = manager.start().then(() => {
      resolved = true;
    });

    await flushTicks();
    expect(resolved).toBe(false);
    expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
      status: 'running',
      endTime: null,
      opStates: [],
    });

    await manager.stop(StopReasons.EXPIRED);
    await running;

    expect(resolved).toBe(true);
    expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
      status: 'success',
      endTime: expect.any(Number),
    });
  });

  it.each([false, undefined])(
    'finalizes immediately when stay_alive is %s',
    async (stayAlive) => {
      const repository = new MemoryFlowRepository();
      const manager = new TaskManager(
        createProvider(),
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition([createRunOp('op-1')], stayAlive),
      );
      manager.bootstrap();
      await manager.start();

      expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
        status: 'success',
        endTime: expect.any(Number),
      });
    },
  );

  describe('restarting ops and groups while parked', () => {
    it('restarts a failed op while parked, returns to parked, and records success once fixed', async () => {
      let attempt = 0;
      const provider: OrchestrationProvider = {
        runTaskManagerOperation: vi.fn(
          async (_flow, _op, _controller, emitter) => {
            attempt++;
            emitter.emit('start');
            emitter.emit('exit', { exitCode: attempt === 1 ? 1 : 0 });
            emitter.emit('end');
          },
        ),
        stopTaskManagerOperation: vi.fn(async () => undefined),
      };

      const repository = new MemoryFlowRepository();
      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition([createRunOp('op-1', 'web')], true),
      );
      manager.bootstrap();

      let resolved = false;
      const running = manager.start().then(() => {
        resolved = true;
      });

      await vi.waitFor(() => expect(attempt).toBe(1));
      await flushTicks();
      expect(resolved).toBe(false);
      expect(repository.getFlowState(TEST_JOB_ID).opStates[0].status).toBe(
        'failed',
      );

      await manager.restartTaskManagerOperation('web', 'op-1');
      await vi.waitFor(() => expect(attempt).toBe(2));
      await flushTicks();

      // Still parked in stay_alive after the restarted op finishes.
      expect(resolved).toBe(false);
      expect(manager.getCurrentGroup()).toBeUndefined();
      expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
        status: 'running',
        endTime: null,
      });
      expect(repository.getFlowState(TEST_JOB_ID).opStates[0].status).toBe(
        'success',
      );

      await manager.stop(StopReasons.EXPIRED);
      await running;
      expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
        status: 'success',
        endTime: expect.any(Number),
      });
    });

    it('restarts an entire group while parked and parks again after all ops finish', async () => {
      const runs: string[] = [];
      const provider: OrchestrationProvider = {
        runTaskManagerOperation: vi.fn(async (_flow, op, _controller, emitter) => {
          runs.push(op.id);
          emitter.emit('start');
          emitter.emit('exit', { exitCode: 0 });
          emitter.emit('end');
        }),
        stopTaskManagerOperation: vi.fn(async () => undefined),
      };

      const repository = new MemoryFlowRepository();
      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition(
          [createRunOp('op-a', 'svc'), createRunOp('op-b', 'svc')],
          true,
        ),
      );
      manager.bootstrap();

      let resolved = false;
      const running = manager.start().then(() => {
        resolved = true;
      });

      await vi.waitFor(() => expect(runs).toHaveLength(2));
      await flushTicks();
      expect(resolved).toBe(false);

      await manager.restartTaskManagerGroupOperations('svc');
      await vi.waitFor(() => expect(runs).toHaveLength(4));
      await flushTicks();

      expect(resolved).toBe(false);
      expect(manager.getCurrentGroup()).toBeUndefined();
      expect(runs.slice(2).sort()).toEqual(['op-a', 'op-b']);

      await manager.stop(StopReasons.EXPIRED);
      await running;
      expect(resolved).toBe(true);
    });

    it('rejects invalid group or opId without disrupting the parked stay_alive state', async () => {
      const provider = createProvider();
      const repository = new MemoryFlowRepository();
      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition(
          [createRunOp('op-1', 'g1'), createRunOp('op-2', 'g2')],
          true,
        ),
      );
      manager.bootstrap();

      const running = manager.start();
      await flushTicks();

      await expect(
        manager.restartTaskManagerOperation('missing', 'op-1'),
      ).rejects.toThrow('GROUP_NOT_FOUND');
      await expect(
        manager.restartTaskManagerOperation('g1', 'missing'),
      ).rejects.toThrow('INVALID_OPID');
      await expect(
        manager.restartTaskManagerOperation('g1', 'op-2'),
      ).rejects.toThrow('INVALID_OPID');
      await expect(
        manager.restartTaskManagerGroupOperations('missing'),
      ).rejects.toThrow('GROUP_NOT_FOUND');

      // Parked state is still intact; a valid restart still works.
      await manager.restartTaskManagerOperation('g2', 'op-2');
      await vi.waitFor(() =>
        expect(provider.runTaskManagerOperation).toHaveBeenCalledTimes(3),
      );
      await flushTicks();

      await manager.stop(StopReasons.STOPPED);
      await running;
    });

    it('stops cleanly when aborted while a restarted op is running in a parked job', async () => {
      let attempt = 0;
      const provider: OrchestrationProvider = {
        runTaskManagerOperation: vi.fn(
          async (_flow, _op, controller, emitter) => {
            attempt++;
            emitter.emit('start');
            if (attempt === 2 && !controller.signal.aborted) {
              await new Promise<void>((resolve) =>
                controller.signal.addEventListener('abort', () => resolve(), {
                  once: true,
                }),
              );
            }
            emitter.emit('exit', { exitCode: 0 });
            emitter.emit('end');
          },
        ),
        stopTaskManagerOperation: vi.fn(async () => undefined),
      };

      const repository = new MemoryFlowRepository();
      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition([createRunOp('op-1', 'web')], true),
      );
      manager.bootstrap();

      const running = manager.start();
      await vi.waitFor(() => expect(attempt).toBe(1));
      await flushTicks();

      await manager.restartTaskManagerOperation('web', 'op-1');
      await vi.waitFor(() => expect(attempt).toBe(2));
      expect(manager.getCurrentGroup()).toBe('web');

      // While 'web' is active, restarting another group is rejected.
      await expect(
        manager.restartTaskManagerOperation('web', 'nonexistent'),
      ).rejects.toThrow('INVALID_OPID');

      await manager.stop(StopReasons.STOPPED);
      await running;

      expect(manager.getCurrentGroup()).toBeUndefined();
      expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
        status: 'success',
        endTime: expect.any(Number),
      });
    });

    it('rejects restarting an inactive group when stay_alive is false', async () => {
      const provider: OrchestrationProvider = {
        runTaskManagerOperation: vi.fn(
          async (_flow, op, controller, emitter) => {
            emitter.emit('start');
            if (op.id === 'op-2' && !controller.signal.aborted) {
              await new Promise<void>((resolve) =>
                controller.signal.addEventListener('abort', () => resolve(), {
                  once: true,
                }),
              );
            }
            emitter.emit('exit', { exitCode: 0 });
            emitter.emit('end');
          },
        ),
        stopTaskManagerOperation: vi.fn(async () => undefined),
      };

      const repository = new MemoryFlowRepository();
      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition(
          [createRunOp('op-1', 'g1'), createRunOp('op-2', 'g2')],
          false,
        ),
      );
      manager.bootstrap();

      const running = manager.start();
      await vi.waitFor(() => expect(manager.getCurrentGroup()).toBe('g2'));

      await expect(
        manager.restartTaskManagerOperation('g1', 'op-1'),
      ).rejects.toThrow('GROUP_NOT_ACTIVE');
      await expect(
        manager.restartTaskManagerGroupOperations('g1'),
      ).rejects.toThrow('GROUP_NOT_ACTIVE');

      await manager.stop(StopReasons.STOPPED);
      await running;
    });
  });

  describe('sidecar restart recovery while parked', () => {
    it('restores finished/failed ops without re-running them and parks in stay_alive again', async () => {
      const ops = [createRunOp('setup'), createRunOp('broken')];
      const def = createJobDefinition(ops, true);
      const flow = createInitialFlow(
        TEST_JOB_ID,
        TEST_PROJECT,
        def,
        ops,
        'running',
        1000,
      );
      Object.assign(flow.state.opStates[0], {
        status: 'success',
        startTime: 1000,
        endTime: 1500,
        exitCode: 0,
        results: { greeting: 'hi' },
      });
      Object.assign(flow.state.opStates[1], {
        status: 'failed',
        startTime: 1500,
        endTime: 2000,
        exitCode: 1,
      });

      const repository = new MemoryFlowRepository();
      repository.setflow(TEST_JOB_ID, flow);
      const provider = createProvider();

      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        def,
      );
      manager.bootstrap();

      let resolved = false;
      const running = manager.start().then(() => {
        resolved = true;
      });

      await flushTicks();
      expect(resolved).toBe(false);
      expect(provider.runTaskManagerOperation).not.toHaveBeenCalled();
      expect(manager.getByPath('setup', 'results.greeting')).toBe('hi');
      expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
        status: 'running',
        startTime: 1000,
        endTime: null,
      });

      await manager.stop(StopReasons.STOPPED);
      await running;

      expect(resolved).toBe(true);
      expect(repository.getFlowState(TEST_JOB_ID)).toMatchObject({
        status: 'failed',
        startTime: 1000,
        endTime: expect.any(Number),
      });
    });
  });
});
