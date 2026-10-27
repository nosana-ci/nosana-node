import type {
  ContainerRun,
  FlowState,
  JobDefinition,
  NosanaClient,
} from '@nosana/kit';
import { logEmitter } from '@nosana/common';
import type { JobRuntimeStatus } from '@nosana/job-runtime/host';

import { HostManager, type SubmitBenchmarkBody } from './hostManager.js';
import { JobRuntimeSession } from '../job/JobRuntimeSession.js';
import type { JobRuntimeEnvironment } from '../job/JobRuntimeEnvironment.js';
import type { ResourceManager } from '../resource/resourceManager.js';
import { nodeAddress } from '../../sdk/index.js';

/**
 * Set on the container by the start script that launched it. Absent when the
 * node was started another way.
 */
export const START_SCRIPT_VERSION_ENV = 'NOSANA_START_SCRIPT_VERSION';

/** An op's status once it has run, however it ended. */
const FINISHED_OP_STATUSES = new Set(['success', 'failed', 'stopped']);

/** The console's benchmark bar (see NodeLog, ConsoleLogger). */
function emitBenchmark(
  method: 'start' | 'progress',
  type: 'call' | 'return',
  payload?: { completed: number; total: number },
): void {
  logEmitter.emit('log', {
    class: 'BenchmarkTaskManager',
    method,
    arguments: [],
    timestamp: new Date().toISOString(),
    type,
    ...(payload ? { payload } : {}),
  });
}

/**
 * The market's admission benchmark: a definition the host manager sends,
 * run as an inline run in a job runtime sidecar, and its whole flow state
 * sent back. Nothing of it is published: it is the node's own hardware data.
 */
export class Benchmark {
  constructor(
    private benchmarkId: string,
    private jobDefinition: JobDefinition,
    private sdk: NosanaClient,
    private environment: JobRuntimeEnvironment,
    private resourceManager: ResourceManager,
    /** The node's data directory, where the run's directory is made. */
    private dataDir: string,
  ) { }

  public async run(): Promise<void> {
    await this.submitResults(await this.executeBenchmark());
  }

  private async executeBenchmark(): Promise<FlowState> {
    const node = nodeAddress();

    for (const op of this.jobDefinition.ops) {
      if (op.type === "container/run") {
        (op.args as ContainerRun).env = {
          ...((op.args as ContainerRun).env || {}),
          authorization: await this.sdk.authorization.generate(node),
        };
      }
    }

    const total = this.jobDefinition.ops.length;

    const session = new JobRuntimeSession({
      sdk: this.sdk,
      environment: this.environment,
      resourceManager: this.resourceManager,
      dataDir: this.dataDir,
      jobAddress: this.benchmarkId,
      project: node,
      inline: this.jobDefinition,
      onStatus: (status: JobRuntimeStatus) =>
        emitBenchmark('progress', 'call', {
          completed: status.opStates.filter((op) =>
            FINISHED_OP_STATUSES.has(op.status ?? ''),
          ).length,
          total,
        }),
    });

    emitBenchmark('start', 'call');
    try {
      await session.start();
      const result = (await session.done)?.result;
      if (!result?.state) {
        throw new Error(
          `Benchmark ${this.benchmarkId} ended without results${result?.error ? `: ${result.error}` : ''}`,
        );
      }
      return result.state;
    } finally {
      emitBenchmark('start', 'return');
      await session.remove();
    }
  }

  private async submitResults(state: FlowState): Promise<void> {
    if (process.env[START_SCRIPT_VERSION_ENV]) {
      state.errors = [
        ...(state.errors ?? []),
        `${START_SCRIPT_VERSION_ENV}=${process.env[START_SCRIPT_VERSION_ENV]}`,
      ];
    }

    // The kit types a container's health log as possibly null, as Docker
    // reports it; the host's schema has it as a list. The state goes as is.
    await HostManager.submitBenchmarkResults(
      this.benchmarkId,
      state as SubmitBenchmarkBody,
    );
  }
}
