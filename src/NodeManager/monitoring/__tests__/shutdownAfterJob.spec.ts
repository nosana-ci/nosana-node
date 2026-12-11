import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLoggingProxy } from '@nosana/common';
import { log } from '../log/NodeLog.js';
import { ConsoleLogger } from '../log/console/ConsoleLogger.js';
import { BasicNode } from '../../node/Node.js';
import { randomAddress } from '../../node/__tests__/kitFakes.js';

const RETRY_MS = 5_000;

/**
 * A node with only what the stop after job needs, behind the logging proxy as
 * the real one is, and a kit whose sends fail as `outcomes` say.
 */
function makeNode(outcomes: Array<'sent' | Error> = [], { extensionRejected = false } = {}) {
  const job = randomAddress();
  const rejectExtension = vi.fn(async () => ({ instruction: 'reject' }));
  const buildSignAndSend = vi.fn(async () => {
    const outcome = outcomes.shift() ?? 'sent';
    if (outcome instanceof Error) throw outcome;
    return 'signature';
  });
  const get = vi.fn(async () => ({ extensionRejected }));
  const target = Object.assign(Object.create(BasicNode.prototype), {
    stopAfterJob: 'off',
    claimedJob: job,
    kit: { jobs: { rejectExtension, get }, solana: { buildSignAndSend } },
  }) as BasicNode;
  return { node: createLoggingProxy(target, 'BasicNode'), job, rejectExtension, buildSignAndSend, get };
}

/** The keys as the node manager passes them on. */
function press(node: BasicNode, ...keys: string[]) {
  for (const key of keys) {
    if (node.stopAfterJobKey(key) === 'rejecting') void node.rejectExtensions();
  }
}

describe('stop after job', () => {
  afterEach(() => vi.useRealTimers());

  it('asks on `s`, and any key but `y` declines without sending', async () => {
    const { node, buildSignAndSend } = makeNode();

    expect(node.stopAfterJobKey('x')).toBe('off');
    expect(node.stopAfterJobKey('s')).toBe('confirming');
    expect(node.stopAfterJobKey('n')).toBe('off');

    expect(buildSignAndSend).not.toHaveBeenCalled();
    expect(await node.shouldShutdownAfterJob()).toBe(false);
  });

  it('rejects the job’s extensions on `y`, and only then stops, for good', async () => {
    const { node, job, rejectExtension, buildSignAndSend } = makeNode();

    press(node, 's', 'Y');

    expect(await node.shouldShutdownAfterJob()).toBe(true);
    expect(rejectExtension).toHaveBeenCalledWith({ job });
    press(node, 's', 'y', 'n');
    expect(await node.shouldShutdownAfterJob()).toBe(true);
    expect(buildSignAndSend).toHaveBeenCalledOnce();
  });

  it('retries a failed send, and fails after three, free to ask again', async () => {
    vi.useFakeTimers();
    const { node, buildSignAndSend } = makeNode([new Error('down'), new Error('down'), new Error('down')]);

    press(node, 's', 'y');
    await vi.advanceTimersByTimeAsync(2 * RETRY_MS);

    expect(await node.shouldShutdownAfterJob()).toBe(false);
    expect(buildSignAndSend).toHaveBeenCalledTimes(3);
    expect(node.stopAfterJobKey('s')).toBe('confirming');
  });

  it('counts a send that failed to confirm but landed, as the job account says', async () => {
    const { node, buildSignAndSend } = makeNode([new Error('blockhash expired')], {
      extensionRejected: true,
    });

    press(node, 's', 'y');

    expect(await node.shouldShutdownAfterJob()).toBe(true);
    expect(buildSignAndSend).toHaveBeenCalledOnce();
  });
});

/**
 * Drives the keys through the real pipeline: the logging proxy around the
 * node, NodeLog, and the console observer.
 */
describe('stop after job plate', () => {
  let logger: ConsoleLogger;
  let output: string[];
  const entry = { method: 'TaskManager.start', log: '', timestamp: Date.now(), job: 'job' };

  beforeEach(() => {
    output = [];
    vi.spyOn(console, 'log').mockImplementation((line) => output.push(String(line)));
    logger = new ConsoleLogger();
    log().addObserver(logger);
  });

  afterEach(() => {
    log().removeObserver(logger);
  });

  it('re-renders on the running-job line, beside the durations, without a new line', async () => {
    const { node } = makeNode();
    logger.update({ ...entry, type: 'process', payload: { expiry: 60 } });
    expect(logger.spinner.text).toContain('Max Duration');
    expect(logger.spinner.text).not.toContain('\n');
    expect(logger.spinner.text).toContain('[s] reject extensions & shut down');

    node.stopAfterJobKey('s');
    expect(logger.spinner.text).toContain("Reject extensions & shut down after this job? Can't be undone [y/N]");

    node.stopAfterJobKey('y');
    expect(logger.spinner.text).toContain('Rejecting extensions...');

    await node.rejectExtensions();
    expect(logger.spinner.text).toContain('Extensions rejected · shutting down after this job');
    expect(logger.spinner.text).not.toContain('\n');
    expect(output).toEqual([]);

    logger.update({ ...entry, type: 'success' });
  });

  it('shows the stop a restart left confirmed onchain, from the claimed job', () => {
    const claimed = createLoggingProxy({ claim: (_: string) => ({ extensionRejected: true }) }, 'JobHandler');
    claimed.claim('job');

    logger.update({ ...entry, type: 'process', payload: { expiry: 60 } });
    expect(logger.spinner.text).toContain('Extensions rejected · shutting down after this job');

    logger.update({ ...entry, type: 'success' });
  });

  it('prints nothing when no job line is on screen', () => {
    const { node } = makeNode();
    node.stopAfterJobKey('s');
    node.stopAfterJobKey('n');
    expect(output).toEqual([]);
  });
});
