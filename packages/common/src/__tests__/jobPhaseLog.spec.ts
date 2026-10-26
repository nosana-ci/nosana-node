import { describe, expect, it } from 'vitest';
import chalk from 'chalk';

import { translateJobPhaseLog } from '../jobPhaseLog.js';
import type { LogEntry } from '../loggingProxy.js';

// Frame text must be environment-independent in these assertions; a real node
// only colors them when stdout is a TTY.
chalk.level = 0;

function entry(partial: Partial<LogEntry>): LogEntry {
  return {
    class: 'DockerContainerOrchestration',
    method: 'pullImage',
    arguments: [],
    timestamp: new Date().toISOString(),
    type: 'call',
    ...partial,
  };
}

describe('translateJobPhaseLog', () => {
  it('returns null for classes it does not own', () => {
    expect(
      translateJobPhaseLog(entry({ class: 'MarketHandler', method: 'check' })),
    ).toBeNull();
    // Same class, but a node-only method — falls through to NodeLog.
    expect(
      translateJobPhaseLog(entry({ method: 'getConnection' })),
    ).toBeNull();
  });

  it('translates pullImage call/return with the flog mirror', () => {
    const call = translateJobPhaseLog(
      entry({ method: 'pullImage', arguments: ['ubuntu:latest'], type: 'call' }),
    )!;
    expect(call.entries).toHaveLength(1);
    expect(call.entries[0]).toMatchObject({
      log: 'Pulling image ubuntu:latest',
      method: 'DockerContainerOrchestration.pullImage',
      type: 'process',
      pending: {
        isPending: true,
        expecting: 'DockerContainerOrchestration.pullImage',
      },
    });
    expect(call.flogs).toEqual([
      { type: 'info', message: 'Pulling image ubuntu:latest' },
    ]);

    const done = translateJobPhaseLog(
      entry({ method: 'pullImage', arguments: ['ubuntu:latest'], type: 'return' }),
    )!;
    expect(done.entries[0]).toMatchObject({
      log: 'Pulled image ubuntu:latest',
      type: 'success',
    });
    expect(done.flogs).toEqual([
      { type: 'info', message: 'Pulled image ubuntu:latest' },
    ]);
  });

  it('translates a failed phase into an error line carrying the cause', () => {
    // The proxy emits a rejection as an `error` entry (never a `return` with
    // an error attached), so this is the only way a failed pull is reported.
    const failed = translateJobPhaseLog(
      entry({
        method: 'pullImage',
        arguments: ['ghcr.io/org/private:v1'],
        type: 'error',
        error: new Error('pull access denied'),
      }),
    )!;
    expect(failed.entries).toHaveLength(1);
    expect(failed.entries[0]).toMatchObject({
      log: 'Error pulling image ghcr.io/org/private:v1: pull access denied',
      type: 'error',
    });
    expect(failed.flogs).toEqual([
      {
        type: 'error',
        message: 'Error pulling image ghcr.io/org/private:v1: pull access denied',
      },
    ]);

    // A rejection with no message still produces the phase's failure line.
    const bare = translateJobPhaseLog(
      entry({ method: 'createNetwork', arguments: ['net-1'], type: 'error' }),
    )!;
    expect(bare.entries[0]).toMatchObject({
      log: 'Error creating network net-1',
      type: 'error',
    });
  });

  it('translates the container lifecycle methods', () => {
    const network = translateJobPhaseLog(
      entry({ method: 'createNetwork', arguments: ['net-1'], type: 'call' }),
    )!;
    expect(network.entries[0].log).toBe('Creating network net-1');

    const run = translateJobPhaseLog(
      entry({ method: 'runContainer', arguments: [{ Image: 'img:1' }], type: 'call' }),
    )!;
    expect(run.entries[0].log).toBe('Starting container img:1');

    const flow = translateJobPhaseLog(
      entry({ method: 'runFlowContainer', arguments: ['img:2'], type: 'return' }),
    )!;
    expect(flow.entries[0]).toMatchObject({
      log: 'Running container img:2',
      type: 'success',
    });
  });

  it('translates the multi progress bar (image pull) frames', () => {
    const start = translateJobPhaseLog(
      entry({
        class: 'MultiProgressBarReporter',
        method: 'start',
        arguments: ['Pulling image big:latest', { format: 'x' }],
      }),
    )!;
    expect(start.entries).toHaveLength(2);
    expect(start.entries[0]).toMatchObject({
      log: 'Pulling image big:latest',
      type: 'stop',
    });
    expect(start.entries[1]).toMatchObject({
      type: 'multi-process-bar-start',
      log: '',
      payload: { optProgressBar: { format: 'x' } },
    });
    expect(start.flogs[0].message).toMatchObject({
      type: 'multi-process-bar-start',
    });

    const event = { status: 'Downloading', progressDetail: { current: 1, total: 2 }, id: 'l1' };
    const update = translateJobPhaseLog(
      entry({ class: 'MultiProgressBarReporter', method: 'update', arguments: [event] }),
    )!;
    expect(update.entries[0]).toMatchObject({
      type: 'multi-process-bar-update',
      payload: { event },
    });

    const stop = translateJobPhaseLog(
      entry({ class: 'MultiProgressBarReporter', method: 'stop', arguments: ['Done'] }),
    )!;
    expect(stop.entries[0]).toMatchObject({ type: 'multi-process-bar-stop' });
    expect(stop.flogs).toEqual([
      { type: 'info', message: { type: 'multi-process-bar-stop' } },
    ]);

    // return-type reporter traces produce nothing.
    expect(
      translateJobPhaseLog(
        entry({ class: 'MultiProgressBarReporter', method: 'update', arguments: [event], type: 'return' }),
      ),
    ).toBeNull();
  });

  it('translates the single progress bar (resource fetch) frames', () => {
    const start = translateJobPhaseLog(
      entry({
        class: 'ProgressBarReporter',
        method: 'start',
        arguments: [
          'Downloading resource model',
          { format: 'x' },
          45.6,
          0,
          { valueFiles: 0, totalFiles: 12 },
        ],
      }),
    )!;
    expect(start.entries[0]).toMatchObject({
      log: 'Downloading resource model',
      type: 'info',
    });
    expect(start.entries[1]).toMatchObject({
      type: 'process-bar-start',
      payload: { total: 45.6, payload: { totalFiles: 12, valueFiles: 0 } },
    });

    const update = translateJobPhaseLog(
      entry({
        class: 'ProgressBarReporter',
        method: 'update',
        arguments: [3.2, { valueFiles: 2 }],
      }),
    )!;
    expect(update.entries[0]).toMatchObject({
      type: 'process-bar-update',
      payload: { current: 3.2, payload: { valueFiles: 2 } },
    });

    const stop = translateJobPhaseLog(
      entry({
        class: 'ProgressBarReporter',
        method: 'stop',
        arguments: ['Downloaded resource model completed'],
      }),
    )!;
    expect(stop.entries[0]).toMatchObject({ type: 'process-bar-stop' });
    expect(stop.entries[1]).toMatchObject({
      log: 'Downloaded resource model completed',
      type: 'info',
    });
    expect(stop.flogs).toEqual([
      { type: 'info', message: { type: 'process-bar-stop' } },
      { type: 'info', message: 'Downloaded resource model completed' },
    ]);
  });

  it('translates ResourceManager volume downloads', () => {
    const call = translateJobPhaseLog(
      entry({
        class: 'ResourceManager',
        method: 'getResourceVolumes',
        arguments: [[{ url: 'https://hf.co/model' }, { url: undefined }]],
        type: 'call',
      }),
    )!;
    expect(call.entries[0]).toMatchObject({
      log: 'Downloading resource https://hf.co/model',
      type: 'info',
    });

    const failed = translateJobPhaseLog(
      entry({
        class: 'ResourceManager',
        method: 'getResourceVolumes',
        arguments: [[{ url: 'https://hf.co/model' }]],
        type: 'error',
        error: new Error('boom'),
      }),
    )!;
    expect(failed.entries[0]).toMatchObject({ type: 'error', log: 'boom' });
    // The op's own error carries it to /flog.
    expect(failed.flogs).toEqual([]);
  });

  it('translates workload stdout (displayLog), from the node or a sidecar', () => {
    for (const store of ['NodeRepository', 'FlowStore']) {
      const translated = translateJobPhaseLog(
        entry({
          class: store,
          method: 'displayLog',
          arguments: ['a line of container output'],
          type: 'call',
        }),
      )!;
      expect(translated.entries[0]).toMatchObject({
        log: 'a line of container output',
        type: 'log',
      });
      expect(translated.flogs).toEqual([]);
    }
  });
});
