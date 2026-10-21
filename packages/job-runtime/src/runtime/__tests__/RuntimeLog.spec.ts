import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import chalk from 'chalk';
import { logEmitter, type LogEntry } from '@nosana/common';

import { TaskManagerRegistry } from '../../taskManager/TaskManagerRegistry.js';
import { RuntimeLog } from '../RuntimeLog.js';
import { LogStream } from '../streams.js';

chalk.level = 0;

const JOB = 'job';

describe('RuntimeLog', () => {
  let stream: LogStream;
  let runtimeLog: RuntimeLog;
  let pushed: any[];
  const task = { addlog: vi.fn() };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stream = new LogStream(JOB);
    pushed = [];
    vi.spyOn(stream, 'push').mockImplementation((entry) => void pushed.push(entry));
    runtimeLog = new RuntimeLog(JOB, stream);
    TaskManagerRegistry.getInstance().register(JOB, task as any);
  });

  afterEach(() => {
    runtimeLog.close();
    TaskManagerRegistry.getInstance().remove(JOB);
    vi.restoreAllMocks();
  });

  it('streams a replayed pull’s progress and mirrors it into the job’s system log', () => {
    logEmitter.emit('log', {
      class: 'MultiProgressBarReporter',
      method: 'update',
      arguments: [{ status: 'Downloading', id: 'layer' }],
      timestamp: new Date().toISOString(),
      type: 'call',
    } as LogEntry);

    expect(pushed).toEqual([
      expect.objectContaining({
        job: JOB,
        type: 'multi-process-bar-update',
        payload: { event: { status: 'Downloading', id: 'layer' } },
      }),
    ]);
    expect(task.addlog).toHaveBeenCalledWith(
      expect.objectContaining({
        opId: 'system',
        group: 'system',
        type: 'info',
        message: {
          type: 'multi-process-bar-update',
          payload: { event: { status: 'Downloading', id: 'layer' } },
        },
      }),
    );
  });

  it('logs the job’s own phases on all three', () => {
    runtimeLog.phase('error', 'Job definition validation failed');

    expect(pushed[0]).toMatchObject({
      job: JOB,
      type: 'error',
      log: 'Job definition validation failed',
    });
    expect(task.addlog).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'Job definition validation failed' }),
    );
    expect(console.error).toHaveBeenCalledWith('Job definition validation failed');
  });

  it('leaves out what is not a job phase', () => {
    logEmitter.emit('log', {
      class: 'MarketHandler',
      method: 'check',
      arguments: [],
      timestamp: new Date().toISOString(),
      type: 'call',
    } as LogEntry);

    expect(pushed).toEqual([]);
  });
  describe('with an entries console', () => {
    let written: string[];

    beforeEach(() => {
      runtimeLog.close();
      written = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
        written.push(String(text));
        return true;
      });
      runtimeLog = new RuntimeLog(JOB, stream, 'entries');
    });

    it('writes each entry whole, marked, and no text line', () => {
      runtimeLog.phase('process', 'Validating job definition');

      expect(written).toHaveLength(1);
      expect(written[0].startsWith('\u001e')).toBe(true);
      expect(JSON.parse(written[0].slice(1))).toMatchObject({
        job: JOB,
        type: 'process',
        log: 'Validating job definition',
        pending: { isPending: true },
      });
      expect(console.log).not.toHaveBeenCalled();
    });

    it('writes the workload’s output too, which node run prints', () => {
      logEmitter.emit('log', {
        class: 'FlowStore',
        method: 'displayLog',
        arguments: ['/docker-entrypoint.sh: Configuration complete\n'],
        timestamp: new Date().toISOString(),
        type: 'call',
      } as LogEntry);

      // One line, the output's own newline escaped inside it.
      expect(written).toHaveLength(1);
      expect(written[0].trimEnd()).not.toContain('\n');
      expect(JSON.parse(written[0].slice(1))).toMatchObject({
        type: 'log',
        log: '/docker-entrypoint.sh: Configuration complete\n',
      });
    });

    it('writes a pull’s progress frames too, which draw its bars', () => {
      logEmitter.emit('log', {
        class: 'MultiProgressBarReporter',
        method: 'update',
        arguments: [{ status: 'Downloading', id: 'layer' }],
        timestamp: new Date().toISOString(),
        type: 'call',
      } as LogEntry);

      expect(JSON.parse(written[0].slice(1))).toMatchObject({
        type: 'multi-process-bar-update',
      });
    });
  });
});

describe('LogStream', () => {
  it('replays its history to a late subscriber and refuses another job', () => {
    const stream = new LogStream(JOB);
    stream.push({ job: JOB, log: 'a', method: 'm', type: 'info', timestamp: 1 });

    const ws = { send: vi.fn(), close: vi.fn() } as any;
    stream.subscribe(ws, JOB);
    expect(JSON.parse(ws.send.mock.calls[0][0])).toEqual({
      path: 'log',
      data: JSON.stringify({ job: JOB, log: 'a', method: 'm', type: 'info', timestamp: 1 }),
    });

    const other = { send: vi.fn(), close: vi.fn() } as any;
    stream.subscribe(other, 'another job');
    expect(other.close).toHaveBeenCalledWith(1008, 'Invalid job address');
    expect(other.send).not.toHaveBeenCalled();
  });

});
