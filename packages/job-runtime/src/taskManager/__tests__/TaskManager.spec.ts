import { describe, expect, it, vi } from 'vitest';
import EventEmitter from 'events';
import type { Flow, JobDefinition, Operation, OperationType } from '@nosana/kit';

import TaskManager, { StopReasons } from '../TaskManager.js';
import type { OrchestrationProvider } from '../ports/index.js';
import { MemoryFlowRepository } from './MemoryFlowRepository.js';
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
});
