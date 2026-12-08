import { describe, expect, it } from 'vitest';

import type { TaskLog } from '../../types.js';
import { TaskLogStore } from '../TaskLogStore.js';

function write(
  store: TaskLogStore,
  opId: string,
  message: string,
  group = 'main',
) {
  store.addLog({
    opId,
    group,
    type: 'info',
    timestamp: Date.now(),
    message,
  });
}

const messages = (logs: TaskLog[]) => logs.map((log) => log.message);

describe('TaskLogStore', () => {
  it('interleaves the operations rather than joining their buffers end to end', () => {
    const store = new TaskLogStore();

    write(store, 'op', 'operation started');
    write(store, 'system', 'pulling image');
    write(store, 'system', 'download complete');
    write(store, 'op', 'serving');

    expect(messages(store.getAllLogs())).toEqual([
      'operation started',
      'pulling image',
      'download complete',
      'serving',
    ]);
  });

  it('orders a group the same way across operations', () => {
    const store = new TaskLogStore();

    write(store, 'op', 'first', 'boot');
    write(store, 'system', 'second', 'boot');
    write(store, 'op', 'third', 'boot');
    write(store, 'op', 'elsewhere', 'other');

    expect(messages(store.getLogsByGroup('boot'))).toEqual([
      'first',
      'second',
      'third',
    ]);
  });

  it('keeps the newest logs when a limit is given', () => {
    const store = new TaskLogStore();

    write(store, 'op', 'first');
    write(store, 'system', 'second');
    write(store, 'op', 'third');
    write(store, 'system', 'fourth');

    expect(messages(store.getAllLogs(2))).toEqual(['third', 'fourth']);
    expect(messages(store.getLogsByGroup('main', 2))).toEqual([
      'third',
      'fourth',
    ]);
    expect(messages(store.getLogsByOp('op', 1))).toEqual(['third']);
  });

  it('reads only as far back as the limit asks for', () => {
    const store = new TaskLogStore();

    for (let i = 0; i < 10000; i++) write(store, 'op', `op ${i}`);
    for (let i = 0; i < 10000; i++) write(store, 'system', `system ${i}`);

    let reads = 0;
    for (const [opId, buffer] of store.opLogBuffers) {
      store.opLogBuffers.set(
        opId,
        new Proxy(buffer, {
          get(target, prop, receiver) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
            return Reflect.get(target, prop, receiver);
          },
        }),
      );
    }

    expect(store.getAllLogs(10)).toHaveLength(10);
    expect(reads).toBeLessThan(100);
  });

  it('returns everything when no limit is given', () => {
    const store = new TaskLogStore();

    write(store, 'op', 'first');
    write(store, 'system', 'second');

    expect(store.getAllLogs()).toHaveLength(2);
  });

  it('keeps the recent end of an operation that logs without stopping', () => {
    const store = new TaskLogStore();

    for (let i = 0; i < 30000; i++) write(store, 'op', `line ${i}`);

    const logs = store.getAllLogs();
    expect(logs.length).toBeLessThanOrEqual(22000);
    expect(logs[logs.length - 1]!.message).toBe('line 29999');
  });
});
