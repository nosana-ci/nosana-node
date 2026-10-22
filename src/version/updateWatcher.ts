import chalk from 'chalk';

import { requestInstall } from '../exitCodes.js';
import { leaveForVersion, newerVersion } from './index.js';

/** How often the registry is asked while the node is in the job loop. */
const POLL_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Watches the registry for a release while the node is in the job loop, and
 * has the wrapper install it beside the running node as soon as there is one.
 * Then the node leaves for it at the next moment leaving costs the job
 * nothing (`leaveDuring`): while it waits for a run, or for its job's sidecar,
 * which runs the job on without it and is taken over by the node that comes
 * back. Anywhere else in the cycle (claiming, finishing) the node is
 * mid-transaction, and leaves at the next of those waits instead.
 *
 * A node of an older wrapper, which does not install on request, leaves all
 * the same and has the wrapper install, which is the downtime there was.
 */
export class UpdateWatcher {
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  private found: string | undefined;
  private resolveReady!: (version: string) => void;

  /**
   * Resolves with the version once it is installed and the node can leave for
   * it; never otherwise.
   */
  readonly ready: Promise<string> = new Promise((resolve) => {
    this.resolveReady = resolve;
  });

  /** Starts watching; one already watching, or done, is left as it is. */
  start(): void {
    if (this.timer || this.found) return;
    this.timer = setInterval(() => void this.poll(), POLL_INTERVAL_MS);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Waits for `wait`, unless an update is ready first: then the node leaves
   * for it from here. Resolves with `wait` all the same when the wrapper
   * would not install the update after all.
   */
  async leaveDuring<T>(wait: Promise<T>): Promise<T> {
    let version: string | undefined;
    await Promise.race([
      wait,
      this.ready.then((ready) => {
        version = ready;
      }),
    ]);
    if (version) await leaveForVersion(version, true);
    return wait;
  }

  private async poll(): Promise<void> {
    // An install asked for by the last poll may still be going.
    if (this.polling) return;
    this.polling = true;
    try {
      const version = await newerVersion();
      if (!version) return;

      console.log(
        chalk.yellow(
          `Version ${version} has been released; installing it to switch to.`,
        ),
      );
      const installed = await requestInstall(version);
      if (installed && !installed.ok) {
        console.log(
          chalk.yellow(
            `Version ${version} could not be installed${
              installed.error ? `: ${installed.error}` : ''
            }; trying again later.`,
          ),
        );
        return;
      }

      this.found = version;
      this.stop();
      this.resolveReady(version);
    } finally {
      this.polling = false;
    }
  }
}

/** The node's one watcher, started as it enters the job loop. */
export const updateWatcher = new UpdateWatcher();
