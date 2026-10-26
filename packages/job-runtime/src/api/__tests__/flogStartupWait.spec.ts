import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createJobRuntimeWsConnectionHandler } from '../wsHandler.js';
import type { JobRuntimeDeps } from '../types.js';

const PROJECT = '11111111111111111111111111111111';

describe('WS /flog', () => {
  let task: any;
  let get: ReturnType<typeof vi.fn>;
  let ws: any;

  function subscribe() {
    const deps = {
      tasks: { get },
      chainJobs: { get: async () => ({ project: PROJECT, timeout: 3600 }) },
      auth: { validate: () => true, validateHeaders: () => true },
    } as unknown as JobRuntimeDeps;
    createJobRuntimeWsConnectionHandler(deps)(ws);
    ws.emit(
      'message',
      JSON.stringify({
        path: '/flog',
        header: 'signed',
        body: { jobAddress: 'job-address' },
      }),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    task = {
      subscribe: vi.fn(),
      getAllLogs: vi.fn(() => []),
      getLogsByOp: vi.fn(() => []),
      getLogsByGroup: vi.fn(() => []),
    };
    get = vi.fn();
    ws = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      close: vi.fn(),
      send: vi.fn(),
      ping: vi.fn(),
    });
  });

  afterEach(() => {
    ws.emit('close');
    vi.useRealTimers();
  });

  it('waits for a starting job to register before subscribing', async () => {
    get.mockReturnValueOnce(undefined).mockReturnValue(task);

    subscribe();
    await vi.advanceTimersByTimeAsync(250);

    expect(get).toHaveBeenCalledTimes(2);
    expect(task.subscribe).toHaveBeenCalledWith(ws, expect.any(Function));
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('gives up after 30 s', async () => {
    get.mockReturnValue(undefined);

    subscribe();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(ws.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_250);
    expect(ws.close).toHaveBeenCalledWith(1008, 'Invalid job address');
  });

  it('stops waiting once the client has gone', async () => {
    get.mockReturnValue(undefined);

    subscribe();
    await vi.advanceTimersByTimeAsync(250);
    ws.readyState = WebSocket.CLOSED;
    await vi.advanceTimersByTimeAsync(250);
    const calls = get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(get).toHaveBeenCalledTimes(calls);
  });
});
