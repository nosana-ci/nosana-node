import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TaskManagerRegistry } from '../../../../task/TaskManagerRegistry.js';
import { TaskLog } from '../../../../task/TaskManager.js';
import { wssTaskManagerLogRoute } from '../log.js';

describe('wssTaskManagerLogRoute', () => {
  function history(count: number): TaskLog[] {
    return Array.from({ length: count }, (_, i) => ({
      opId: 'op',
      group: 'main',
      type: 'info' as const,
      timestamp: i + 1,
      message: `line ${i}`,
    }));
  }

  // The real getters apply the limit themselves, newest first.
  let buffered: TaskLog[] = [];
  const recent = (limit = Infinity) =>
    buffered.length > limit ? buffered.slice(-limit) : buffered;

  const task = {
    subscribe: vi.fn(),
    getAllLogs: vi.fn((limit?: number) => recent(limit)),
    getLogsByOp: vi.fn((_: string, limit?: number) => recent(limit)),
    getLogsByGroup: vi.fn((_: string, limit?: number) => recent(limit)),
  };
  const ws = {
    readyState: WebSocket.OPEN,
    close: vi.fn(),
    send: vi.fn(),
  } as any;

  function replayed(): string[] {
    return ws.send.mock.calls.map(
      ([frame]: [string]) => JSON.parse(JSON.parse(frame).data).message,
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    buffered = [];
    vi.spyOn(TaskManagerRegistry.getInstance(), 'get').mockReturnValue(
      task as any,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('waits for a starting job to register before subscribing', async () => {
    const get = vi
      .spyOn(TaskManagerRegistry.getInstance(), 'get')
      .mockReturnValueOnce(undefined)
      .mockReturnValue(task as any);

    const route = wssTaskManagerLogRoute(ws, '', {
      jobAddress: 'job-address',
    });
    await vi.advanceTimersByTimeAsync(250);
    await route;

    expect(get).toHaveBeenCalledTimes(2);
    expect(task.subscribe).toHaveBeenCalledWith(ws, expect.any(Function));
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('asks only for the window it will send, rather than the whole history', async () => {
    buffered = history(10);

    await wssTaskManagerLogRoute(ws, '', {
      jobAddress: 'job-address',
      limit: 3,
    });

    expect(task.getAllLogs).toHaveBeenCalledWith(3);
    expect(replayed()).toEqual(['line 7', 'line 8', 'line 9']);
  });

  it('bounds a client that asks for no limit at all', async () => {
    buffered = history(7000);

    await wssTaskManagerLogRoute(ws, '', { jobAddress: 'job-address' });

    expect(task.getAllLogs).toHaveBeenCalledWith(5000);
    expect(ws.send).toHaveBeenCalledTimes(5000);
    expect(replayed()[0]).toBe('line 2000');
  });

  it('replays only what a client has not seen when it asks with since', async () => {
    buffered = history(5);

    await wssTaskManagerLogRoute(ws, '', {
      jobAddress: 'job-address',
      since: 3,
    });

    expect(replayed()).toEqual(['line 3', 'line 4']);
  });

  it('passes the window through to a filtered read', async () => {
    buffered = history(10);

    await wssTaskManagerLogRoute(ws, '', {
      jobAddress: 'job-address',
      opId: 'op',
      limit: 2,
    });
    expect(task.getLogsByOp).toHaveBeenCalledWith('op', 2);

    await wssTaskManagerLogRoute(ws, '', {
      jobAddress: 'job-address',
      group: 'main',
      limit: 2,
    });
    expect(task.getLogsByGroup).toHaveBeenCalledWith('main', 2);
  });
});
