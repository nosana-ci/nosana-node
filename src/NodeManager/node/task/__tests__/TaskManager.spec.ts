import { describe, expect, it, vi } from 'vitest';
import EventEmitter from 'events';
import type { Flow, JobDefinition, Operation, OperationType } from '@nosana/sdk';

import TaskManager, { StopReasons } from '../TaskManager.js';
import { NodeRepository } from '../../../repository/NodeRepository.js';
import type { Provider } from '../../../provider/Provider.js';

vi.mock('../../../monitoring/reportError.js', () => ({
  reportError: vi.fn(),
}));

vi.mock('../../../configs/configs.js', () => ({
  configs: () => ({
    frp: {
      serverAddr: 'test.frp.server.com',
      serverPort: 7000,
    },
  }),
}));

vi.mock('../../../configs/NodeConfigs.js', () => ({
  NodeConfigsSingleton: {
    getInstance: vi.fn().mockReturnValue({ options: { isNodeRun: false } }),
  },
}));

vi.mock('../../../sdk/index.js', () => ({
  getSDK: () => ({
    solana: {
      wallet: {
        publicKey: { toString: () => 'test-node-address' },
      },
    },
  }),
}));

const TEST_JOB_ID = 'test-job';
const TEST_PROJECT = 'test-project';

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

function createRepository(): NodeRepository {
  const db = {
    data: { flows: {} as Record<string, Flow> },
    write: () => {},
  };
  return new NodeRepository(db as any);
}

/**
 * A provider stub that runs each op through its normal event lifecycle,
 * exiting with the given exit code per op id (default 0), or emitting an
 * 'error' for op ids listed in `erroringOps`.
 */
function createProvider(
  exitCodes: Record<string, number> = {},
  erroringOps: string[] = [],
): Provider {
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
    startJobRuntimeSidecar: vi.fn(() => Promise.resolve()),
    stopJobRuntimeSidecar: vi.fn(() => Promise.resolve()),
  } as unknown as Provider;
}

/**
 * A provider stub for service-like ops: each op keeps running until its abort
 * controller fires (e.g. the job is stopped or expires), then exits with the
 * given exit code — mimicking a container killed by SIGTERM.
 */
function createServiceProvider(
  exitCodes: Record<string, number> = {},
): Provider {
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
    startJobRuntimeSidecar: vi.fn(() => Promise.resolve()),
    stopJobRuntimeSidecar: vi.fn(() => Promise.resolve()),
  } as unknown as Provider;
}

async function runJob(
  provider: Provider,
  ops: JobDefinition['ops'],
): Promise<NodeRepository> {
  const repository = createRepository();
  const manager = new TaskManager(
    provider,
    repository,
    TEST_JOB_ID,
    TEST_PROJECT,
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
      const repository = createRepository();
      const manager = new TaskManager(
        createServiceProvider(),
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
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
      const repository = createRepository();
      const manager = new TaskManager(
        createServiceProvider(),
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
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
      const repository = createRepository();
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
      } as unknown as Provider;

      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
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

  describe('job runtime sidecar', () => {
    /** A service provider that records the order of op and sidecar calls. */
    function createSidecarProvider(order: string[]): Provider {
      const service = createServiceProvider({ server: 0 });
      return {
        ...service,
        runTaskManagerOperation: vi.fn(
          (
            flow: Flow,
            op: Operation<OperationType>,
            controller: AbortController,
            emitter: EventEmitter,
          ) => {
            order.push(`run:${op.id}`);
            return service.runTaskManagerOperation(
              flow,
              op,
              controller,
              emitter,
            );
          },
        ),
        startJobRuntimeSidecar: vi.fn(async () => {
          order.push('sidecar:start');
        }),
        stopJobRuntimeSidecar: vi.fn(async () => {
          order.push('sidecar:stop');
        }),
      } as unknown as Provider;
    }

    it('starts the sidecar before the first op and stops it when the job ends', async () => {
      const order: string[] = [];
      const provider = createSidecarProvider(order);
      const repository = createRepository();
      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        createJobDefinition([createRunOp('server')]),
      );
      manager.bootstrap();

      const running = manager.start();
      await new Promise((resolve) => setImmediate(resolve));
      expect(provider.startJobRuntimeSidecar).toHaveBeenCalledTimes(1);
      expect(provider.startJobRuntimeSidecar).toHaveBeenCalledWith(
        expect.objectContaining({ id: TEST_JOB_ID }),
      );
      expect(order).toEqual(['sidecar:start', 'run:server']);

      await manager.stop(StopReasons.STOPPED);
      await running;

      // Once from start()'s cleanup, once more from stop().
      expect(provider.stopJobRuntimeSidecar).toHaveBeenCalledWith(TEST_JOB_ID);
      expect(provider.stopJobRuntimeSidecar).toHaveBeenCalledTimes(2);
      expect(repository.getFlowState(TEST_JOB_ID).status).toEqual('success');
    });

    it('stops the sidecar when the job completes on its own', async () => {
      const provider = {
        ...createProvider(),
        startJobRuntimeSidecar: vi.fn(() => Promise.resolve()),
        stopJobRuntimeSidecar: vi.fn(() => Promise.resolve()),
      } as unknown as Provider;

      const repository = await runJob(provider, [createRunOp('op-1')]);

      expect(provider.startJobRuntimeSidecar).toHaveBeenCalledTimes(1);
      expect(provider.stopJobRuntimeSidecar).toHaveBeenCalledTimes(1);
      expect(provider.stopJobRuntimeSidecar).toHaveBeenCalledWith(TEST_JOB_ID);
      expect(repository.getFlowState(TEST_JOB_ID).status).toEqual('success');
    });

    it('reports a sidecar failure off the node and runs the job', async () => {
      const { reportError } = await import('../../../monitoring/reportError.js');
      const provider = {
        ...createProvider(),
        startJobRuntimeSidecar: vi.fn(() =>
          Promise.reject(new Error('no image')),
        ),
      } as unknown as Provider;

      const repository = await runJob(provider, [createRunOp('op-1')]);

      expect(repository.getFlowState(TEST_JOB_ID).status).toEqual('success');
      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({
          error_type: 'jobRuntimeSidecarStart',
          error_message: 'no image',
        }),
      );
    });

    it('skips ops a stop marked while the sidecar was starting', async () => {
      let releaseSidecar!: () => void;
      const provider = {
        ...createProvider(),
        startJobRuntimeSidecar: vi.fn(
          () => new Promise<void>((resolve) => (releaseSidecar = resolve)),
        ),
        stopJobRuntimeSidecar: vi.fn(() => Promise.resolve()),
      } as unknown as Provider;
      const repository = createRepository();
      const manager = new TaskManager(
        provider,
        repository,
        TEST_JOB_ID,
        TEST_PROJECT,
        createJobDefinition([createRunOp('op-1')]),
      );
      manager.bootstrap();

      const running = manager.start();
      await new Promise((resolve) => setImmediate(resolve));
      const stopping = manager.stop(StopReasons.STOPPED);
      releaseSidecar();
      await stopping;
      await running;

      expect(provider.runTaskManagerOperation).not.toHaveBeenCalled();
      expect(repository.getFlowState(TEST_JOB_ID).opStates[0].status).toEqual(
        'stopped',
      );
    });
  });
});
