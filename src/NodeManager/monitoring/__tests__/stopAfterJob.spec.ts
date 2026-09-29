import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';


import { createLoggingProxy } from '../proxy/loggingProxy.js';
import { log } from '../log/NodeLog.js';
import { ConsoleLogger } from '../log/console/ConsoleLogger.js';

/**
 * Drives the operator toggle through the real pipeline: the logging proxy
 * around the node, NodeLog, and the console observer.
 */
describe('stop after job toggle', () => {
  const node = createLoggingProxy(
    {
      stopAfterJob: false,
      toggleStopAfterJob() {
        this.stopAfterJob = !this.stopAfterJob;
        return this.stopAfterJob;
      },
    },
    'BasicNode',
  );

  let logger: ConsoleLogger;
  let output: string[];

  beforeEach(() => {
    output = [];
    vi.spyOn(console, 'log').mockImplementation((line) => output.push(String(line)));
    logger = new ConsoleLogger();
    log().addObserver(logger);
  });

  afterEach(() => {
    log().removeObserver(logger);
  });

  it('announces each flip', () => {
    node.toggleStopAfterJob();
    expect(output.at(-1)).toContain('STOP AFTER JOB');

    node.toggleStopAfterJob();
    expect(output.at(-1)).toContain('AUTO LOOP');
  });

  it('badges the running-job line, where other logs are swallowed', () => {
    const entry = { method: 'TaskManager.start', log: '', timestamp: Date.now(), job: 'job' };
    logger.update({ ...entry, type: 'process', payload: { expiry: 60 } });

    node.toggleStopAfterJob();
    expect(logger.spinner.text).toContain('STOP AFTER JOB');
    expect(output.at(-1)).toContain('STOP AFTER JOB');

    node.toggleStopAfterJob();
    expect(logger.spinner.text).not.toContain('STOP AFTER JOB');

    logger.update({ ...entry, type: 'success' });
  });
});
