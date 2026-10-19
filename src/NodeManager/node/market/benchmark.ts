import { Client, ContainerRunArgs, JobDefinition } from "@nosana/sdk";

import { HostManager } from './hostManager.js';
import { TaskManager, OperationProgressStatuses } from '@nosana/job-runtime/taskManager';
import { Provider } from "../../provider/Provider.js";
import { NodeRepository } from "../../repository/NodeRepository.js";
import { createLoggingProxy, logEmitter } from '@nosana/common';
import { createTaskContext } from '../jobRuntime.js';

/**
 * Set on the container by the start script that launched it. Absent when the
 * node was started another way.
 */
export const START_SCRIPT_VERSION_ENV = 'NOSANA_START_SCRIPT_VERSION';

export class Benchmark {
  constructor(
    private benchmarkId: string,
    private jobDefinition: JobDefinition,
    private sdk: Client,
    private provider: Provider,
    private repository: NodeRepository,
  ) { }

  public async run(): Promise<void> {
    await this.executeBenchmark();
    await this.submitResults();
  }

  private async executeBenchmark(): Promise<void> {
    for (const op of this.jobDefinition.ops) {
      if (op.type === "container/run") {
        (op.args as ContainerRunArgs).env = {
          ...((op.args as ContainerRunArgs).env || {}),
          authorization: await this.sdk.authorization.generate(
            this.sdk.solana.provider!.wallet.publicKey.toString()
          ),
        };
      }
    }

    const task = createLoggingProxy(
      new TaskManager(
        this.provider,
        this.repository,
        this.benchmarkId,
        this.sdk.solana.wallet.publicKey.toString(),
        createTaskContext(),
        this.jobDefinition,
      ),
      'BenchmarkTaskManager',
    );

    const total = this.jobDefinition.ops.length;
    const events = task.getEventsEmitter();

    const onUpdate = () => {
      // Defer so we read status after the FINISHED setter (which runs
      // after the relay listener that fires this event).
      queueMicrotask(() => {
        const statuses = task.getOperationsStatus();
        const completed = Object.values(statuses).filter(
          (s) => s === OperationProgressStatuses.FINISHED,
        ).length;
        logEmitter.emit('log', {
          class: 'BenchmarkTaskManager',
          method: 'progress',
          arguments: [],
          timestamp: new Date().toISOString(),
          type: 'call',
          payload: { completed, total },
        });
      });
    };

    events.on('flow:updated', onUpdate);

    try {
      task.bootstrap();
      await task.start();
    } catch (error) {
      console.error('Error executing benchmark:', error);
    } finally {
      events.off('flow:updated', onUpdate);
    }
  }

  private async submitResults(): Promise<void> {
    const flowResults = this.repository.getFlow(this.benchmarkId);
    if (!flowResults) throw new Error(`Cannot find results for flow with id ${this.benchmarkId}`);

    if (process.env[START_SCRIPT_VERSION_ENV]) {
      flowResults.state.errors = [
        ...(flowResults.state.errors ?? []),
        `${START_SCRIPT_VERSION_ENV}=${process.env[START_SCRIPT_VERSION_ENV]}`,
      ];
    }

    await HostManager.submitBenchmarkResults(this.benchmarkId, flowResults.state);

    this.repository.deleteflow(this.benchmarkId);
  }
}