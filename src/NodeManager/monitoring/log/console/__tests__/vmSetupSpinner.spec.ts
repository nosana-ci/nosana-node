import { afterEach, describe, expect, it, vi } from 'vitest';
import chalk from 'chalk';

import { ConsoleLogger } from '../ConsoleLogger.js';
import type { NodeLogEntry } from '../../NodeLog.js';

chalk.level = 0;

const entry = (method: string, type: string, extra: Partial<NodeLogEntry> = {}): NodeLogEntry => ({
  method,
  type,
  log: '',
  job: 'job',
  timestamp: Date.now(),
  ...extra,
});

const setup = (type: string, log = '') =>
  entry('VmJobRuntime.setup', type, {
    log,
    ...(type === 'process'
      ? { pending: { isPending: true, expecting: 'VmJobRuntime.setup' } }
      : {}),
  });

/** A job VM's setup shows as one spinner, never as lines of its own. */
describe('the VM setup spinner', () => {
  let logger: ConsoleLogger;

  afterEach(() => {
    (logger as any).spinner?.stop();
    vi.restoreAllMocks();
  });

  it('shows the benchmark’s VM setup in its bar until the first op reports', () => {
    logger = new ConsoleLogger(true);
    logger.update(entry('BenchmarkTaskManager.start', 'process'));
    const bar = () => (logger as any).spinner.text as string;

    logger.update(setup('process'));
    expect(bar()).toContain('Setting up VM');

    // Booted, but the guest has not run an op yet.
    logger.update(setup('success'));
    expect(bar()).toContain('Setting up VM');

    logger.update(
      entry('BenchmarkTaskManager.progress', 'update', { payload: { completed: 0, total: 3 } }),
    );
    expect(bar()).toContain('Ops: 0/3');
    expect((logger as any).renderTaskManagerBar()).not.toContain('Setting up VM');
  });

  it('drops the setup from the bar when it fails', () => {
    logger = new ConsoleLogger(true);
    logger.update(entry('BenchmarkTaskManager.start', 'process'));
    logger.update(setup('process'));
    logger.update(setup('error'));
    expect((logger as any).spinner.text).toContain('Ops: 0/0');
  });

  it('spins "Setting up VM" for a job, then ticks it off, printing no boot step', () => {
    const write = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    logger = new ConsoleLogger(true);

    logger.update(setup('process', 'Setting up VM'));
    expect((logger as any).spinner.text).toBe('Setting up VM');
    const succeed = vi.spyOn((logger as any).spinner, 'succeed');

    logger.update(setup('success', 'VM is ready'));
    expect(succeed).toHaveBeenCalledWith('VM is ready');
    expect(write).not.toHaveBeenCalled();
  });
});
