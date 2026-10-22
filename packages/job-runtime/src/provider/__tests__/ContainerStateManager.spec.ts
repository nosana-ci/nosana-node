import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'stream';
import { EventEmitter } from 'events';
import type Dockerode from 'dockerode';

import { ContainerStateManager } from '../ContainerStateManager.js';
import { rawStat } from '../../api/runtime/__tests__/fakeDocker.js';

/** A readable that stays open and produces nothing until destroyed. */
function openStream(): Readable {
  return new Readable({ read() {} });
}

/** Encode a single Docker multiplexed log frame (non-TTY stream format). */
function frame(type: 'stdout' | 'stderr', payload: string): Buffer {
  const body = Buffer.from(payload, 'utf-8');
  const header = Buffer.alloc(8);
  header.writeUInt8(type === 'stdout' ? 1 : 2, 0);
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('ContainerStateManager', () => {
  let unhandled: unknown[];
  let onUnhandled: (reason: unknown) => void;

  beforeEach(() => {
    unhandled = [];
    onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  it('does not leak an unhandled rejection when wait() is aborted while the container is still running', async () => {
    const controller = new AbortController();

    // dockerode's `.wait({ abortSignal })` rejects with an AbortError when the
    // signal fires while the request is still in flight (container running) —
    // exactly what happens when an op times out or is stopped mid-run.
    const wait = new Promise<void>((_resolve, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => {
          const err: any = new Error('The operation was aborted');
          err.code = 'ABORT_ERR';
          err.cause = controller.signal.reason;
          reject(err);
        },
        { once: true },
      );
    });

    const container = {
      logs: async () => openStream(),
      stats: async () => openStream(),
      wait: () => wait,
      inspect: async () => ({ State: { Status: 'running' } }),
    } as unknown as Dockerode.Container;

    const manager = new ContainerStateManager(
      container,
      controller,
      new EventEmitter(),
      undefined, // no restart policy -> uses the `.wait()` branch
    );

    await manager.startMonitoring();

    // A timeout / stop aborts the op while the container is still running.
    controller.abort('expired');

    await flush();

    expect(unhandled).toEqual([]);
    expect(manager.getState()).toBe('exited');

    manager.stopMonitoring();
  });

  it('emits every frame when a single data chunk carries multiple multiplexed frames', async () => {
    const controller = new AbortController();
    const logStream = new Readable({ read() {} });

    const container = {
      logs: async () => logStream,
      stats: async () => openStream(),
      wait: () => new Promise<void>(() => {}), // stays running
      inspect: async () => ({ State: { Status: 'running' } }),
    } as unknown as Dockerode.Container;

    const emitter = new EventEmitter();
    const received: Array<{ log: string; type: string }> = [];
    emitter.on('log', (log, type) => received.push({ log, type }));

    const manager = new ContainerStateManager(
      container,
      controller,
      emitter,
      undefined,
    );

    await manager.startMonitoring();

    // At container exit Docker flushes the trailing stderr line and the final
    // stdout result line together, coalesced into a single chunk.
    const chunk = Buffer.concat([
      frame('stderr', '2026-06-08T00:51:01Z \n'),
      frame('stdout', '2026-06-08T00:51:01Z {"devices":[]}\n'),
    ]);
    logStream.push(chunk);

    await flush();

    expect(received).toEqual([
      { log: '\n', type: 'stderr' },
      { log: '{"devices":[]}\n', type: 'stdout' },
    ]);

    manager.stopMonitoring();
  });

  it('emits a frame that is split across two data chunks', async () => {
    const controller = new AbortController();
    const logStream = new Readable({ read() {} });

    const container = {
      logs: async () => logStream,
      stats: async () => openStream(),
      wait: () => new Promise<void>(() => {}), // stays running
      inspect: async () => ({ State: { Status: 'running' } }),
    } as unknown as Dockerode.Container;

    const emitter = new EventEmitter();
    const received: Array<{ log: string; type: string }> = [];
    emitter.on('log', (log, type) => received.push({ log, type }));

    const manager = new ContainerStateManager(
      container,
      controller,
      emitter,
      undefined,
    );

    await manager.startMonitoring();

    const full = frame('stdout', '2026-06-08T00:51:01Z {"devices":[]}\n');
    // The TCP/stream layer can split a single frame across data events.
    logStream.push(full.subarray(0, 12));
    logStream.push(full.subarray(12));

    await flush();

    expect(received).toEqual([
      { log: '{"devices":[]}\n', type: 'stdout' },
    ]);

    manager.stopMonitoring();
  });

  it('waitForLogsDrained waits for the final buffered frames before resolving after exit', async () => {
    const controller = new AbortController();
    const logStream = new Readable({ read() {} });
    let resolveWait!: () => void;
    const wait = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });

    const container = {
      logs: async () => logStream,
      stats: async () => openStream(),
      wait: () => wait,
      inspect: async () => ({ State: { Status: 'exited' } }),
    } as unknown as Dockerode.Container;

    const emitter = new EventEmitter();
    const received: string[] = [];
    emitter.on('log', (log) => received.push(log));

    const manager = new ContainerStateManager(
      container,
      controller,
      emitter,
      undefined,
    );

    await manager.startMonitoring();

    // Container process exits, but the final result line is still in flight on
    // the (separate) log stream connection.
    resolveWait();
    await manager.waitForExit();

    let drained = false;
    const drainedPromise = manager
      .waitForLogsDrained(2000)
      .then(() => {
        drained = true;
      });

    await flush();
    expect(drained).toBe(false); // must not resolve while the stream is open

    logStream.push(frame('stdout', '2026-06-08T00:51:01Z {"devices":[]}\n'));
    logStream.push(null); // EOF -> 'end' -> 'close'
    await drainedPromise;

    expect(drained).toBe(true);
    expect(received).toContain('{"devices":[]}\n');

    manager.stopMonitoring();
  });

  it('marks the container exited when wait() resolves naturally', async () => {
    const controller = new AbortController();

    const container = {
      logs: async () => openStream(),
      stats: async () => openStream(),
      wait: () => Promise.resolve(),
      inspect: async () => ({ State: { Status: 'exited' } }),
    } as unknown as Dockerode.Container;

    const manager = new ContainerStateManager(
      container,
      controller,
      new EventEmitter(),
      undefined,
    );

    await manager.startMonitoring();
    await flush();

    expect(unhandled).toEqual([]);
    expect(manager.getState()).toBe('exited');

    manager.stopMonitoring();
  });
  it('polls instead of waiting when a failed liveness probe may restart the container', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();

      const container = {
        logs: async () => openStream(),
        stats: async () => openStream(),
        // A restart resolves `wait()`; on that branch it would end the op.
        wait: () => Promise.resolve(),
        inspect: async () => ({ State: { Status: 'running' } }),
      } as unknown as Dockerode.Container;

      const manager = new ContainerStateManager(
        container,
        controller,
        new EventEmitter(),
        undefined, // no restart policy — the health check is what allows restarts
        true,
      );

      await manager.startMonitoring();
      await vi.advanceTimersByTimeAsync(1000);

      // The poll loop, not `wait()`, is what tracks the container now.
      expect(manager.getState()).toBe('running');

      manager.stopMonitoring();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not read a health-triggered restart as the op exiting', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let inspected = 'running';
      let releaseRestart!: () => void;

      const container = {
        logs: async () => openStream(),
        stats: async () => openStream(),
        wait: () => new Promise<void>(() => {}),
        inspect: async () => ({ State: { Status: inspected } }),
        restart: () =>
          new Promise<void>((resolve) => {
            // A restart stops the container before starting it again, which is
            // long enough for the poll loop to confirm an exit several times over.
            inspected = 'exited';
            releaseRestart = () => {
              inspected = 'running';
              resolve();
            };
          }),
      } as unknown as Dockerode.Container;

      const manager = new ContainerStateManager(
        container,
        controller,
        new EventEmitter(),
        undefined,
        true,
      );

      await manager.startMonitoring();
      await vi.advanceTimersByTimeAsync(1000);
      expect(manager.getState()).toBe('running');

      let exitObserved = false;
      manager.waitForExit().then(() => {
        exitObserved = true;
      });

      const restarted = manager.restartContainer();

      // Sit in the restart for longer than it takes to confirm an exit.
      await vi.advanceTimersByTimeAsync(5000);
      expect(exitObserved).toBe(false);
      expect(manager.getState()).not.toBe('exited');

      releaseRestart();
      expect(await restarted).toBe(true);
      expect(manager.getState()).toBe('running');

      await vi.advanceTimersByTimeAsync(1000);
      expect(exitObserved).toBe(false);

      manager.stopMonitoring();
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows the logs from after the last line recorded when resuming', async () => {
    const lastRecorded = '2026-10-22T10:05:00.500Z';
    const sinceSecond = Math.floor(Date.parse(lastRecorded) / 1000) + 1;

    // The timestamp as a log frame carries it, and as a recorded ms string.
    for (const timestamp of [lastRecorded, String(Date.parse(lastRecorded))]) {
      const logs = vi.fn(async () => openStream());
      const container = {
        logs,
        stats: async () => openStream(),
        wait: () => new Promise<void>(() => {}),
        inspect: async () => ({ State: { Status: 'running' } }),
      } as unknown as Dockerode.Container;
      const manager = new ContainerStateManager(
        container,
        new AbortController(),
        new EventEmitter(),
        undefined,
      );

      manager.resumeLogsAfter(timestamp);
      await manager.startMonitoring();

      expect(logs).toHaveBeenCalledWith(expect.objectContaining({ since: sinceSecond }));
      manager.stopMonitoring();
    }
  });

  describe('stats', () => {
    /** A container whose stats stream carries the given readings. */
    function statsContainer(...lines: string[]) {
      const stats = new Readable({ read() {} });
      for (const line of lines) stats.push(`${line}\n`);
      return {
        logs: async () => openStream(),
        stats: async () => stats,
        wait: () => new Promise(() => {}),
      } as unknown as Dockerode.Container;
    }

    async function emittedStats(
      container: Dockerode.Container,
      gpuStat?: () => Promise<any>,
    ): Promise<any[]> {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const emitter = new EventEmitter();
        const stats: any[] = [];
        emitter.on('stat', (stat) => stats.push(stat));
        const manager = new ContainerStateManager(
          container,
          new AbortController(),
          emitter,
          undefined,
          false,
          gpuStat,
        );
        await manager.startMonitoring();
        await flush();
        await vi.advanceTimersByTimeAsync(5000);
        await flush();
        manager.stopMonitoring();
        return stats;
      } finally {
        vi.useRealTimers();
      }
    }

    it('emits the busiest reading of each interval', async () => {
      const stats = await emittedStats(
        statsContainer(rawStat(20, '2026-01-01T00:00:00Z'), rawStat(60, '2026-01-01T00:00:01Z')),
      );

      expect(stats).toHaveLength(1);
      expect(stats[0].cpu.cpu_percent).toBe(60);
      expect(stats[0]).not.toHaveProperty('gpu');
    });

    it('adds the container’s GPU share to a GPU op’s reading', async () => {
      const gpu = { gpu_percent: 97, memory_usage: 6282, memory_limit: 8192, memory_percent: 76, devices: [] };

      const stats = await emittedStats(
        statsContainer(rawStat(20, '2026-01-01T00:00:00Z')),
        async () => gpu,
      );

      expect(stats).toHaveLength(1);
      expect(stats[0].gpu).toEqual(gpu);
    });

    it('still emits the reading when the GPU cannot be read', async () => {
      const stats = await emittedStats(
        statsContainer(rawStat(20, '2026-01-01T00:00:00Z')),
        async () => {
          throw new Error('nvidia-smi missing');
        },
      );

      expect(stats).toHaveLength(1);
      expect(stats[0]).not.toHaveProperty('gpu');
    });
  });
});
