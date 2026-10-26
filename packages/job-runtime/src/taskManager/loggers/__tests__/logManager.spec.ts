import { describe, expect, it } from 'vitest';

import TaskManager, { TaskLog } from '../../TaskManager.js';
import { addLog, getAllLogs, getLogsByGroup, getLogsByOp } from '../logManager.js';

function createTask() {
  return {
    opLogBuffers: new Map<string, TaskLog[]>(),
    subscribers: new Set(),
    logMatchers: new Map(),
  } as unknown as TaskManager;
}

function write(
  task: TaskManager,
  opId: string,
  message: string,
  group = 'main',
) {
  addLog.call(task, {
    opId,
    group,
    type: 'info',
    timestamp: Date.now(),
    message,
  });
}

const messages = (logs: TaskLog[]) => logs.map((log) => log.message);

describe('logManager', () => {
  it('interleaves the operations rather than joining their buffers end to end', () => {
    const task = createTask();

    write(task, 'op', 'operation started');
    write(task, 'system', 'pulling image');
    write(task, 'system', 'download complete');
    write(task, 'op', 'serving');

    expect(messages(getAllLogs.call(task))).toEqual([
      'operation started',
      'pulling image',
      'download complete',
      'serving',
    ]);
  });

  it('orders a group the same way across operations', () => {
    const task = createTask();

    write(task, 'op', 'first', 'boot');
    write(task, 'system', 'second', 'boot');
    write(task, 'op', 'third', 'boot');
    write(task, 'op', 'elsewhere', 'other');

    expect(messages(getLogsByGroup.call(task, 'boot'))).toEqual([
      'first',
      'second',
      'third',
    ]);
  });

  it('keeps the newest logs when a limit is given', () => {
    const task = createTask();

    write(task, 'op', 'first');
    write(task, 'system', 'second');
    write(task, 'op', 'third');
    write(task, 'system', 'fourth');

    expect(messages(getAllLogs.call(task, 2))).toEqual(['third', 'fourth']);
    expect(messages(getLogsByGroup.call(task, 'main', 2))).toEqual([
      'third',
      'fourth',
    ]);
    expect(messages(getLogsByOp.call(task, 'op', 1))).toEqual(['third']);
  });

  it('reads only as far back as the limit asks for', () => {
    const task = createTask();

    for (let i = 0; i < 10000; i++) write(task, 'op', `op ${i}`);
    for (let i = 0; i < 10000; i++) write(task, 'system', `system ${i}`);

    // Count every element the merge actually looks at.
    let reads = 0;
    const buffers = (task as any).opLogBuffers as Map<string, TaskLog[]>;
    for (const [opId, buffer] of buffers) {
      buffers.set(
        opId,
        new Proxy(buffer, {
          get(target, prop, receiver) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
            return Reflect.get(target, prop, receiver);
          },
        }),
      );
    }

    expect(getAllLogs.call(task, 10)).toHaveLength(10);
    expect(reads).toBeLessThan(100);
  });

  it('returns everything when no limit is given', () => {
    const task = createTask();

    write(task, 'op', 'first');
    write(task, 'system', 'second');

    expect(getAllLogs.call(task)).toHaveLength(2);
  });

  it('keeps the recent end of an operation that logs without stopping', () => {
    const task = createTask();

    for (let i = 0; i < 30000; i++) write(task, 'op', `line ${i}`);

    const logs = getAllLogs.call(task);
    expect(logs.length).toBeLessThanOrEqual(22000);
    expect(logs[logs.length - 1]!.message).toBe('line 29999');
  });
});
