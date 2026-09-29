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

  it('re-renders the mode plate on the running-job line, without a new line', () => {
    const entry = { method: 'TaskManager.start', log: '', timestamp: Date.now(), job: 'job' };
    logger.update({ ...entry, type: 'process', payload: { expiry: 60 } });
    expect(logger.spinner.text).toContain('[s] stop after job');

    node.toggleStopAfterJob();
    expect(logger.spinner.text).toContain('[s] keep looping');

    node.toggleStopAfterJob();
    expect(logger.spinner.text).toContain('[s] stop after job');
    expect(output).toEqual([]);

    logger.update({ ...entry, type: 'success' });
  });

  it('prints nothing when no job line is on screen', () => {
    node.toggleStopAfterJob();
    node.toggleStopAfterJob();
    expect(output).toEqual([]);
  });
});
