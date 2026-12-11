import { describe, it, expect, vi } from 'vitest';
import { Readable } from 'stream';
import { EventEmitter } from 'events';
import type Dockerode from 'dockerode';
import type { ExposedPort, HealthCheck } from '@nosana/kit';

import { ExposedPortHealthCheck } from '../ExposedPortHealthCheck.js';

/**
 * The checker shells `curl` into the frpc container and reads the HTTP status
 * off stdout. This stands in for that container, replaying whatever the service
 * is meant to be answering at the moment the check runs.
 */
function frpcAnswering(status: (cmd: string[]) => string): Dockerode.Container {
  return {
    exec: async ({ Cmd }: { Cmd: string[] }) => ({
      start: async () => {
        const stream = new Readable({ read() {} });
        const body = status(Cmd);
        process.nextTick(() => {
          stream.push(body);
          stream.push(null);
        });
        return stream;
      },
    }),
  } as unknown as Dockerode.Container;
}

const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const httpCheck = (extra: Partial<HealthCheck> = {}) =>
  ({
    type: 'http',
    path: '/health',
    method: 'GET',
    expected_status: 200,
    continuous: true,
    ...extra,
  }) as HealthCheck;

const portMap = (...checks: HealthCheck[]) =>
  new Map<string, ExposedPort>([
    [
      'expose-id',
      { port: 80, type: 'api', health_checks: checks } as ExposedPort,
    ],
  ]);

/** Wires a checker up to a service whose answer the test controls. */
function harness(
  check: HealthCheck | HealthCheck[],
  restart?: () => Promise<boolean>,
) {
  // What the service answers, per path; a path not listed answers `status`.
  const state = { status: '200', byPath: {} as Record<string, string> };
  const emitter = new EventEmitter();
  const startups: Array<{ id: string }> = [];
  const failures: Array<{ id: string }> = [];
  const recoveries: Array<{ id: string }> = [];
  const commands: string[][] = [];
  const logs: string[] = [];

  emitter.on('healthcheck:startup:success', (payload) => startups.push(payload));
  emitter.on('healthcheck:continuous:failure', (payload) =>
    failures.push(payload),
  );
  emitter.on('healthcheck:continuous:recovered', (payload) =>
    recoveries.push(payload),
  );
  emitter.on('log', (message) => logs.push(String(message)));

  const answer = (cmd: string[]) => {
    commands.push(cmd);
    const path = new URL(cmd[cmd.length - 1]).pathname;
    return state.byPath[path] ?? state.status;
  };

  const checker = new ExposedPortHealthCheck(
    'flow-1',
    frpcAnswering(answer),
    emitter,
    'app-container',
    restart,
    5,
    5,
  );
  checker.addExposedPortsMap(portMap(...[check].flat()));

  return { state, checker, startups, failures, recoveries, commands, logs };
}

describe('ExposedPortHealthCheck', () => {
  it('restarts the container when a check fails after the service was healthy', async () => {
    const restart = vi.fn(async () => {
      // A restart that works: the service answers again on the way back up.
      state.status = '200';
      return true;
    });

    const { state, checker, startups, failures } = harness(
      httpCheck({ restart_on_failure: true }),
      restart,
    );

    checker.startServiceExposedUrlHealthCheck();
    await waitFor(() => startups.length === 1);

    // The service stops answering after having been online.
    state.status = '500';

    await waitFor(() => restart.mock.calls.length === 1);
    expect(failures).toHaveLength(1);

    // The port goes back to startup probing, so it reports itself online again
    // once the restarted service answers.
    await waitFor(() => startups.length === 2);

    checker.stopAllHealthChecks();
  });

  it('reports a failure without restarting when the check does not opt in', async () => {
    const restart = vi.fn(async () => true);

    const { state, checker, startups, failures } = harness(
      httpCheck(),
      restart,
    );

    checker.startServiceExposedUrlHealthCheck();
    await waitFor(() => startups.length === 1);

    state.status = '500';

    // The first failure after startup is reported, and that is the whole
    // effect: the container is left alone.
    await waitFor(() => failures.length === 1);
    expect(restart).not.toHaveBeenCalled();

    checker.stopAllHealthChecks();
  });

  it('stops restarting once max_restarts is reached', async () => {
    const restart = vi.fn(async () => {
      state.status = '200';
      return true;
    });

    const { state, checker, startups, logs } = harness(
      httpCheck({ restart_on_failure: true, max_restarts: 2 }),
      restart,
    );

    checker.startServiceExposedUrlHealthCheck();

    // A service that keeps coming back and falling over again.
    for (let attempt = 1; attempt <= 2; attempt++) {
      await waitFor(() => startups.length === attempt);
      state.status = '500';
      await waitFor(() => restart.mock.calls.length === attempt);
    }

    await waitFor(() => startups.length === 3);
    state.status = '500';

    await waitFor(() => logs.some((log) => log.includes('restart limit (2)')));
    expect(restart).toHaveBeenCalledTimes(2);

    checker.stopAllHealthChecks();
  });

  it('probes a continuous check that follows a startup-only one', async () => {
    const restart = vi.fn(async () => true);
    const { state, checker, startups } = harness(
      [
        httpCheck({ path: '/startup', continuous: false }),
        httpCheck({ path: '/liveness', restart_on_failure: true }),
      ],
      restart,
    );

    checker.startServiceExposedUrlHealthCheck();
    await waitFor(() => startups.length === 1);

    state.byPath['/liveness'] = '500';

    await waitFor(() => restart.mock.calls.length === 1);

    checker.stopAllHealthChecks();
  });

  it('takes the port offline only after failure_threshold failed probes', async () => {
    const { state, checker, startups, failures, commands } = harness(
      httpCheck({ failure_threshold: 3 }),
    );

    checker.startServiceExposedUrlHealthCheck();
    await waitFor(() => startups.length === 1);

    state.status = '500';
    const probesBeforeOutage = commands.length;

    await waitFor(() => failures.length === 1);
    expect(commands.length - probesBeforeOutage).toBeGreaterThanOrEqual(3);

    checker.stopAllHealthChecks();
  });

  it('brings the port back online once its check passes again', async () => {
    const { state, checker, startups, failures, recoveries } = harness(
      httpCheck(),
    );

    checker.startServiceExposedUrlHealthCheck();
    await waitFor(() => startups.length === 1);

    state.status = '500';
    await waitFor(() => failures.length === 1);

    state.status = '200';
    await waitFor(() => recoveries.length === 1);
    expect(startups).toHaveLength(1);

    checker.stopAllHealthChecks();
  });

  it('keeps a port offline until every one of its continuous checks passes', async () => {
    const { state, checker, startups, failures, recoveries } = harness([
      httpCheck({ path: '/liveness' }),
      httpCheck({ path: '/readiness' }),
    ]);

    checker.startServiceExposedUrlHealthCheck();
    await waitFor(() => startups.length === 1);

    state.byPath['/liveness'] = '500';
    await waitFor(() => failures.length === 1);

    // The second check failing too is the same outage, not a new one.
    state.byPath['/readiness'] = '500';
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(failures).toHaveLength(1);

    state.byPath['/liveness'] = '200';
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(recoveries).toHaveLength(0);

    state.byPath['/readiness'] = '200';
    await waitFor(() => recoveries.length === 1);

    checker.stopAllHealthChecks();
  });

  it('bounds a continuous probe by the timeout its check sets', async () => {
    const { checker, startups, commands } = harness(
      httpCheck({ timeout_seconds: 7 }),
    );

    checker.startServiceExposedUrlHealthCheck();
    await waitFor(() => startups.length === 1);
    const probesAtStartup = commands.length;
    await waitFor(() => commands.length > probesAtStartup);

    const maxTime = (cmd: string[]) => cmd[cmd.indexOf('--max-time') + 1];
    expect(maxTime(commands[0])).toBe('60');
    expect(maxTime(commands[commands.length - 1])).toBe('7');

    checker.stopAllHealthChecks();
  });

  it('does not re-arm its probes when the op is torn down mid-restart', async () => {
    let releaseRestart!: (restarted: boolean) => void;
    const restart = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          releaseRestart = resolve;
        }),
    );

    const { state, checker, startups } = harness(
      httpCheck({ restart_on_failure: true }),
      restart,
    );

    checker.startServiceExposedUrlHealthCheck();
    await waitFor(() => startups.length === 1);

    state.status = '500';
    await waitFor(() => restart.mock.calls.length === 1);

    // The op ends (timeout, stop, expiry) while the restart is still in flight.
    checker.stopAllHealthChecks();
    state.status = '200';
    releaseRestart(true);

    // Nothing starts probing a container that is going away.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(startups).toHaveLength(1);
  });
});
