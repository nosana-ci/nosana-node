import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import chalk from 'chalk';
import { logEmitter, type LogEntry } from '@nosana/common';

import { log, type LogObserver, type NodeLogEntry } from '../NodeLog.js';
import { trackVmSetup, VM_SETUP_NODE_LOG_METHOD } from '../vmSetupLog.js';

chalk.level = 0;

function emit(entry: Partial<LogEntry>): void {
  logEmitter.emit('log', {
    arguments: [],
    timestamp: new Date().toISOString(),
    type: 'call',
    ...entry,
  } as LogEntry);
}

describe('NodeLog', () => {
  let entries: NodeLogEntry[];
  const observer: LogObserver = {
    isNodeObserver: () => true,
    update: (entry) => entries.push(entry),
  };

  beforeEach(() => {
    entries = [];
    log().addObserver(observer);
  });

  afterEach(() => {
    log().removeObserver(observer);
  });

  it('shows the job running while the node waits on its runtime', () => {
    emit({ class: 'JobHandler', method: 'runWithErrorHandling', type: 'call' });
    emit({ class: 'JobHandler', method: 'runWithErrorHandling', type: 'return' });

    expect(entries.map(({ method, type }) => ({ method, type }))).toEqual([
      { method: 'TaskManager.start', type: 'process' },
      { method: 'TaskManager.start', type: 'success' },
    ]);
  });

  it('gives the running job its onchain start, for a node that took it over', () => {
    emit({
      class: 'JobHandler',
      method: 'register',
      arguments: ['job', { time: 1_700_000_000 }, { timeout: 300 }],
    });
    emit({ class: 'JobHandler', method: 'runWithErrorHandling', type: 'call' });

    expect(entries.find(({ method }) => method === 'TaskManager.start')?.payload).toEqual({
      expiry: 300,
      startedAt: 1_700_000_000_000,
    });
  });

  it('says why a job’s VM could not be set up', async () => {
    const failure = new Error('QEMU exited during boot (code 1).');
    const setup = trackVmSetup('job', () => Promise.reject(failure));

    await expect(setup).rejects.toBe(failure);
    expect(entries.at(-1)).toEqual(
      expect.objectContaining({
        method: VM_SETUP_NODE_LOG_METHOD,
        type: 'error',
        log: 'Failed to set up the VM: QEMU exited during boot (code 1).',
      }),
    );
  });

  it('shows a job’s phases as the job runtime sidecar does', () => {
    emit({
      class: 'DockerContainerOrchestration',
      method: 'pullImage',
      arguments: ['ubuntu'],
      type: 'error',
      error: new Error('pull access denied'),
    });

    expect(entries).toEqual([
      expect.objectContaining({
        method: 'DockerContainerOrchestration.pullImage',
        type: 'error',
        log: 'Error pulling image ubuntu: pull access denied',
      }),
    ]);
  });
});
