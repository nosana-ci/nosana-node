import { afterEach, describe, expect, it, vi } from 'vitest';
import chalk from 'chalk';

import { ConsoleLogger } from '../ConsoleLogger.js';

chalk.level = 0;

/**
 * The running-job bar: how long the job has run, against its maximum. A node
 * that took a job over after a restart counts from the run's start onchain,
 * not from its own.
 */
describe('the running-job bar', () => {
  const start = (payload: object) => {
    const logger = new ConsoleLogger(true);
    logger.update({
      method: 'TaskManager.start',
      type: 'process',
      log: '',
      job: 'job',
      timestamp: Date.now(),
      payload,
    });
    return logger;
  };
  let logger: ConsoleLogger | undefined;

  afterEach(() => {
    logger?.update({ method: 'TaskManager.start', type: 'success', log: '', job: 'job', timestamp: Date.now() });
    logger = undefined;
    vi.restoreAllMocks();
  });

  it('counts from the run’s start onchain', () => {
    logger = start({ expiry: 300, startedAt: Date.now() - 90_000 });

    const bar = (logger as any).renderTaskManagerBar() as string;
    expect(bar).toContain('Duration: 1m 30s');
    expect(bar).toContain('Max Duration: 5m 0s');
  });

  it('counts from now without one', () => {
    logger = start({ expiry: 300 });

    expect((logger as any).renderTaskManagerBar()).toContain('Duration: 0s');
  });
});
