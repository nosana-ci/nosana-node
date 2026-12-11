import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ContinuousProbe,
  ContinuousHealthCheck,
  resolveProbeTiming,
} from '../ContinuousProbe.js';

const intervalMs = 1000;
const defaults = { intervalMs, timeoutSeconds: 20, failureThreshold: 1 };

const check = (extra: Partial<ContinuousHealthCheck> = {}) =>
  ({
    type: 'http',
    path: '/liveness',
    method: 'GET',
    expected_status: 200,
    continuous: true,
    ...extra,
  }) as ContinuousHealthCheck;

/** A probe whose answers the test scripts, one per tick, and whose changes it records. */
function scripted(
  answers: boolean[],
  extra: Partial<ContinuousHealthCheck> = {},
) {
  const changes: boolean[] = [];
  const runProbe = vi.fn(async () => answers.shift() ?? true);
  const probe = new ContinuousProbe(check(extra), defaults, runProbe, (down) =>
    changes.push(down),
  );
  return { probe, changes, runProbe };
}

const ticks = (count: number) =>
  vi.advanceTimersByTimeAsync(count * intervalMs);

describe('ContinuousProbe', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts the service down only after failure_threshold probes fail in a row', async () => {
    const { probe, changes } = scripted([false, false, false], {
      failure_threshold: 3,
    });
    probe.start();

    await ticks(2);
    expect(changes).toEqual([]);

    await ticks(1);
    expect(changes).toEqual([true]);
    expect(probe.isDown).toBe(true);

    probe.stop();
  });

  it('starts the count again after a probe passes', async () => {
    const { probe, changes } = scripted(
      [false, false, true, false, false, true],
      { failure_threshold: 3 },
    );
    probe.start();

    await ticks(6);
    expect(changes).toEqual([]);

    probe.stop();
  });

  it('reports each transition once, and up again on the first probe that passes', async () => {
    const { probe, changes } = scripted([false, false, false, true, true]);
    probe.start();

    await ticks(5);
    expect(changes).toEqual([true, false]);
    expect(probe.isDown).toBe(false);

    probe.stop();
  });

  it('skips a tick while a slow probe is still running', async () => {
    let answer!: (passed: boolean) => void;
    const runProbe = vi.fn(
      () => new Promise<boolean>((resolve) => (answer = resolve)),
    );
    const probe = new ContinuousProbe(check(), defaults, runProbe, vi.fn());
    probe.start();

    await ticks(3);
    expect(runProbe).toHaveBeenCalledTimes(1);

    answer(true);
    await ticks(1);
    expect(runProbe).toHaveBeenCalledTimes(2);

    probe.stop();
  });

  it('says nothing once stopped, even for a probe already running', async () => {
    let answer!: (passed: boolean) => void;
    const changes: boolean[] = [];
    const probe = new ContinuousProbe(
      check(),
      defaults,
      () => new Promise<boolean>((resolve) => (answer = resolve)),
      (down) => changes.push(down),
    );
    probe.start();
    await ticks(1);

    probe.stop();
    answer(false);
    await ticks(1);

    expect(changes).toEqual([]);
  });

  it('probes on the interval and with the timeout the check sets', async () => {
    const { probe, runProbe } = scripted([], {
      interval_seconds: 5,
      timeout_seconds: 10,
    });
    probe.start();

    await ticks(4);
    expect(runProbe).not.toHaveBeenCalled();

    await ticks(1);
    expect(runProbe).toHaveBeenCalledWith(expect.anything(), 10);

    probe.stop();
  });
});

describe('resolveProbeTiming', () => {
  it('keeps the defaults for settings the check leaves out', () => {
    expect(resolveProbeTiming(check(), defaults)).toEqual(defaults);
  });

  it('takes the settings the check gives', () => {
    expect(
      resolveProbeTiming(
        check({
          interval_seconds: 60,
          timeout_seconds: 10,
          failure_threshold: 5,
        }),
        defaults,
      ),
    ).toEqual({ intervalMs: 60000, timeoutSeconds: 10, failureThreshold: 5 });
  });
});
