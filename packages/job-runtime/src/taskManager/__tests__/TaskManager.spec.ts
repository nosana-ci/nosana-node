import { describe, expect, it, vi } from 'vitest';
import EventEmitter from 'events';
import type { Flow, JobDefinition, Operation, OperationType } from '@nosana/kit';

import TaskManager, { StopReasons } from '../TaskManager.js';
import type { OrchestrationProvider } from '../ports/index.js';
import { createInitialFlow } from '../helpers/createInitialFlow.js';
import { MemoryFlowRepository } from './MemoryFlowRepository.js';
import { TaskLogStore } from '../loggers/TaskLogStore.js';
import { configureJobRuntime } from '../runtimeConfig.js';

const reportError = vi.fn();
configureJobRuntime({
  frpsServerAddress: 'test.frp.server.com',
  version: '0.0.0-test',
  onError: reportError,
});

const TEST_JOB_ID = 'test-job';
const TEST_PROJECT = 'test-project';
const TEST_CONTEXT = { host: 'test-node-address' };

function createJobDefinition(
  ops: JobDefinition['ops'],
): JobDefinition {
  return {
    version: '0.1',
    type: 'container',
    ops,
  } as JobDefinition;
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

/**
 * A provider stub that runs each op through its normal event lifecycle,
 * exiting with the given exit code per op id (default 0), or emitting an
 * 'error' for op ids listed in `erroringOps`.
 */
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
    stopTaskManagerOperation: vi.fn(async () => {}),
  } as unknown as OrchestrationProvider;
}

/**
 * A provider stub for service-like ops: each op keeps running until its abort
 * controller fires (e.g. the job is stopped or expires), then exits with the
 * given exit code — mimicking a container killed by SIGTERM.
 */
function createServiceProvider(
  exitCodes: Record<string, number> = {},
): OrchestrationProvider {
  return {
    runTaskManagerOperation: vi.fn(
      async (
        _flow: Flow,
        op: Operation<OperationType>,
        controller: AbortController,
        emitter: EventEmitter,
      ) => {
        emitter.emit('start');
        await new Promise<void>((resolve) => {
          if (controller.signal.aborted) return resolve();
          controller.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
        emitter.emit('exit', { exitCode: exitCodes[op.id] ?? 143 });
        emitter.emit('end');
      },
    ),
    stopTaskManagerOperation: vi.fn(async () => {}),
  } as unknown as OrchestrationProvider;
}

async function runJob(
  provider: OrchestrationProvider,
  ops: JobDefinition['ops'],
): Promise<MemoryFlowRepository> {
  const repository = new MemoryFlowRepository();
  const manager = new TaskManager(
    provider,
    repository,
    TEST_JOB_ID,
    TEST_PROJECT,
    TEST_CONTEXT,
    createJobDefinition(ops),
  );
  manager.bootstrap();
  await manager.start();
  return repository;
}

describe('TaskManager', () => {
  describe('final flow status', () => {
    it('marks the flow as success when all ops exit with code 0', async () => {
      const repository = await runJob(createProvider(), [
        createRunOp('op-1'),
        createRunOp('op-2'),
      ]);

      const state = repository.getFlowState(TEST_JOB_ID);
      expect(state.opStates.map((op) => op.status)).toEqual([
        'success',
        'success',
      ]);
      expect(state.status).toEqual('success');
    });

    it('marks the flow as failed when any op exits with a non-zero code', async () => {
      const repository = await runJob(createProvider({ 'op-2': 1 }), [
        createRunOp('op-1'),
        createRunOp('op-2'),
        createRunOp('op-3'),
      ]);

      const state = repository.getFlowState(TEST_JOB_ID);
      expect(state.opStates.map((op) => op.status)).toEqual([
        'success',
        'failed',
        'success',
      ]);
      expect(state.status).toEqual('failed');
    });

    it('marks the flow as failed when any parallel op in a group fails', async () => {
      const repository = await runJob(createProvider({ 'op-2': 137 }), [
        createRunOp('op-1', 'group-1'),
        createRunOp('op-2', 'group-1'),
      ]);

      const state = repository.getFlowState(TEST_JOB_ID);
      expect(state.status).toEqual('failed');
    });

    it('marks the flow as failed when an op errors during execution', async () => {
      const repository = await runJob(createProvider({}, ['op-1']), [
        createRunOp('op-1'),
      ]);

      const state = repository.getFlowState(TEST_JOB_ID);
      expect(state.opStates[0].status).toEqual('failed');
      expect(state.status).toEqual('failed');
    });

    it('marks a stopped service job as success when no op failed', async () => {
      const repository = new MemoryFlowRepository();
      const manager = new TaskManager(
        createServiceProvider(),
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition([createRunOp('server')]),
      );
      manager.bootstrap();

      const running = manager.start();
      await new Promise((resolve) => setImmediate(resolve));
      await manager.stop(StopReasons.STOPPED);
      await running;

      const state = repository.getFlowState(TEST_JOB_ID);
      expect(state.opStates[0].status).toEqual('stopped');
      expect(state.status).toEqual('success');
    });

    it('marks an expired service job as success when no op failed', async () => {
      const repository = new MemoryFlowRepository();
      const manager = new TaskManager(
        createServiceProvider(),
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition([createRunOp('server')]),
      );
      manager.bootstrap();

      const running = manager.start();
      await new Promise((resolve) => setImmediate(resolve));
      await manager.stop(StopReasons.EXPIRED);
      await running;

      const state = repository.getFlowState(TEST_JOB_ID);
      expect(state.opStates[0].status).toEqual('success');
      expect(state.status).toEqual('success');
    });

    it('marks a stopped job as failed when an op had already failed', async () => {
      const repository = new MemoryFlowRepository();
      const provider = {
        ...createProvider(),
        runTaskManagerOperation: vi.fn(
          async (
            _flow: Flow,
            op: Operation<OperationType>,
            controller: AbortController,
            emitter: EventEmitter,
          ) => {
            emitter.emit('start');
            if (op.id === 'setup') {
              emitter.emit('exit', { exitCode: 1 });
            } else {
              await new Promise<void>((resolve) => {
                if (controller.signal.aborted) return resolve();
                controller.signal.addEventListener('abort', () => resolve(), {
                  once: true,
                });
              });
              emitter.emit('exit', { exitCode: 143 });
            }
            emitter.emit('end');
          },
        ),
      } as unknown as OrchestrationProvider;

      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition([createRunOp('setup'), createRunOp('server')]),
      );
      manager.bootstrap();

      const running = manager.start();
      await new Promise((resolve) => setImmediate(resolve));
      await manager.stop(StopReasons.STOPPED);
      await running;

      const state = repository.getFlowState(TEST_JOB_ID);
      expect(state.opStates.map((op) => op.status)).toEqual([
        'failed',
        'stopped',
      ]);
      expect(state.status).toEqual('failed');
    });
  });

  describe('a flow its sidecar left mid-job', () => {
    const ops = [createRunOp('setup'), createRunOp('serve')];

    /**
     * The records as the sidecar left them: the flow running since 1000,
     * `setup` over with a result, `serve` running on its container.
     */
    function interruptedFlow(): Flow {
      const flow = createInitialFlow(
        TEST_JOB_ID,
        TEST_PROJECT,
        createJobDefinition(ops),
        ops,
        'running',
        1000,
      );
      Object.assign(flow.state.opStates[0], {
        status: 'success',
        startTime: 1000,
        endTime: 2000,
        exitCode: 0,
        results: { token: 'abc' },
      });
      Object.assign(flow.state.opStates[1], {
        status: 'running',
        startTime: 1500,
        providerId: 'left-running',
      });
      return flow;
    }

    async function resume(provider: OrchestrationProvider) {
      const repository = new MemoryFlowRepository();
      repository.setflow(TEST_JOB_ID, interruptedFlow());
      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition(ops),
      );
      manager.bootstrap();
      await manager.start();
      return { repository, manager };
    }

    it('runs only the operations that were not over, and keeps the start', async () => {
      const provider = createProvider();
      const { repository, manager } = await resume(provider);

      const run = vi.mocked(provider.runTaskManagerOperation).mock.calls;
      expect(run.map(([, op]) => op.id)).toEqual(['serve']);

      const state = repository.getFlowState(TEST_JOB_ID);
      expect(state.startTime).toBe(1000);
      expect(state.status).toBe('success');
      expect(state.opStates[0]).toMatchObject({
        status: 'success',
        endTime: 2000,
        results: { token: 'abc' },
      });
      // The results of an operation that was over still read for the others.
      expect(manager.getByPath('setup', 'results.token')).toBe('abc');
    });

    it('keeps the start of an operation resumed on its container', async () => {
      const provider = {
        runTaskManagerOperation: vi.fn(
          async (_flow: Flow, _op: unknown, _controller: unknown, emitter: EventEmitter) => {
            emitter.emit('start', { resumed: true });
            emitter.emit('exit', { exitCode: 0 });
            emitter.emit('end');
          },
        ),
        stopTaskManagerOperation: vi.fn(async () => undefined),
      } as unknown as OrchestrationProvider;

      const { repository } = await resume(provider);

      expect(repository.getFlowState(TEST_JOB_ID).opStates[1]).toMatchObject({
        status: 'success',
        startTime: 1500,
        exitCode: 0,
      });
    });

    it('starts an operation afresh, with a new start, when its container was not found', async () => {
      const { repository } = await resume(createProvider());

      const serve = repository.getFlowState(TEST_JOB_ID).opStates[1];
      expect(serve.status).toBe('success');
      expect(serve.startTime).toBeGreaterThan(1500);
    });
  });

  describe('stopping for a mid-job definition update', () => {
    it('stops active containers without stamping endTime, emitting status:end, or deleting job volumes', async () => {
      const ops: TaskManagerOps = [
        {
          id: 'data',
          type: 'container/create-volume',
          args: { name: 'shared' },
        },
        createRunOp('serve'),
      ];
      let releaseServe!: () => void;
      const serveStarted = new Promise<void>((resolve) => {
        releaseServe = resolve;
      });
      const provider: OrchestrationProvider = {
        runTaskManagerOperation: vi.fn(
          async (_flow, op, controller, emitter) => {
            emitter.emit('start');
            if (op.id === 'serve') {
              releaseServe();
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
        stopTaskManagerOperation: vi.fn(async () => {}),
      };

      const repository = new MemoryFlowRepository();
      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        TEST_CONTEXT,
        createJobDefinition(ops),
      );
      const events: string[] = [];
      manager
        .getEventsEmitter()
        .on('flow:updated', ({ type }: { type: string }) => events.push(type));

      manager.bootstrap();
      const running = manager.start();
      await serveStarted;

      await manager.stop(StopReasons.UPDATE);
      await running;

      const state = repository.getFlowState(TEST_JOB_ID);
      expect(state.status).toBe('updating');
      expect(state.endTime).toBeNull();
      expect(events).toContain('status:updating');
      expect(events).not.toContain('status:end');
      expect(state.opStates[1]).toMatchObject({
        operationId: 'serve',
        status: 'stopped',
      });
      // Only container/run ops are stopped during an update; job volumes stay intact.
      const stoppedTypes = vi
        .mocked(provider.stopTaskManagerOperation)
        .mock.calls.map(([, op]) => op.type);
      expect(stoppedTypes).toEqual(['container/run']);
    });

    it('shares a job-scoped TaskLogStore across replacement TaskManagers without duplicating close listeners', () => {
      const repository = new MemoryFlowRepository();
      const logStore = new TaskLogStore();
      const first = new TaskManager(
        createProvider(),
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        { ...TEST_CONTEXT, logStore },
        createJobDefinition([createRunOp('serve')]),
      );
      const second = new TaskManager(
        createProvider(),
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        { ...TEST_CONTEXT, logStore },
        createJobDefinition([createRunOp('serve')]),
      );

      const sent: string[] = [];
      const closeHandlers: Array<() => void> = [];
      const fakeWs = {
        OPEN: 1,
        readyState: 1,
        send: (frame: string) => sent.push(frame),
        once: vi.fn((event: string, cb: () => void) => {
          if (event === 'close') closeHandlers.push(cb);
        }),
      } as any;

      first.subscribe(fakeWs, () => true);

      first.addlog({
        opId: 'serve',
        group: 'serve',
        type: 'container',
        message: 'from-old',
        timestamp: 100,
      });
      second.addlog({
        opId: 'serve',
        group: 'serve',
        type: 'container',
        message: 'from-new',
        timestamp: 100,
      });

      expect(sent.map((frame) => JSON.parse(JSON.parse(frame).data).message)).toEqual([
        'from-old',
        'from-new',
      ]);
      const replayed = second.getAllLogs();
      expect(replayed.map((log) => log.message)).toEqual(['from-old', 'from-new']);
      expect(replayed[1].timestamp).toBeGreaterThan(replayed[0].timestamp);
      expect(closeHandlers).toHaveLength(1);
      closeHandlers[0]();
      second.addlog({
        opId: 'serve',
        group: 'serve',
        type: 'container',
        message: 'after-close',
        timestamp: 200,
      });
      expect(sent).toHaveLength(2);
    });
  });
});
