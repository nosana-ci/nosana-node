import fs from 'fs/promises';
import path from 'path';
import type { JobDefinition, NosanaClient } from '@nosana/kit';
import { describeError } from '@nosana/common';
import {
  isReadableStatus,
  JOB_RUNTIME_FILES,
  JOB_RUNTIME_HOST_SOCKET,
  JOB_RUNTIME_SEED_VERSION,
  readJson,
  safeRemoveMountTree,
  writeJsonAtomic,
  type JobRuntimeConsole,
  type JobRuntimeErrorReport,
  type JobRuntimeSeed,
  type JobRuntimeStatus,
  type StopReason,
} from '@nosana/job-runtime/host';

import { reportError } from '../../monitoring/reportError.js';
import { JobRuntimeHost } from './JobRuntimeHost.js';
import type { JobRuntimeEnvironment } from './JobRuntimeEnvironment.js';

/**
 * How often a sidecar that exits before its result is started again before
 * the job is finished on what it last wrote, and how long apart. An
 * environment that does not restart its runtime (a VM) gives up at once.
 */
const MAX_RUNTIME_RESTARTS = 5;
const RUNTIME_RESTART_DELAY_MS = 5_000;

export interface JobRuntimeSessionOptions {
  /** The node's client: it signs what the sidecar asks it to. */
  sdk: NosanaClient;
  /** Where the job's runtime runs. */
  environment: JobRuntimeEnvironment;
  /** The node's data directory; the job's directory is made under it. */
  dataDir: string;
  jobAddress: string;
  /**
   * Whose images and resources these are: an onchain job's project, and the
   * node itself for an inline run, which also runs as it.
   */
  project: string;
  /** An inline run's definition; absent for an onchain job. */
  inline?: JobDefinition;
  noSwap?: boolean;
  /** The sidecar's status as it sends it, while the socket is served. */
  onStatus?: (status: JobRuntimeStatus) => void;
  /** Override for diagnostic error reports (defaults to host-manager `reportError` on onchain jobs). */
  onErrorReport?: (report: JobRuntimeErrorReport) => void;
  /** What the sidecar's console carries (see JobRuntimeConsole). */
  console?: JobRuntimeConsole;
}

/** A promise, and what resolves it. */
interface Signal {
  /** Resolves once `resolve` is called. */
  promise: Promise<void>;
  /** Resolves `promise`; a later call does nothing. */
  resolve: () => void;
}

/**
 * One job's runtime from the node's side: the job's directory (the seed in,
 * the status and the cache changes out), the socket served in it, and the
 * sidecar, which the node starts and then waits for to exit. The onchain job
 * handler, the market benchmark and `nosana node run` all run their job
 * through one.
 */
export class JobRuntimeSession {
  private readonly host: JobRuntimeHost;
  private readonly dir: string;
  private exited: Promise<JobRuntimeStatus | undefined> | undefined;
  private removing = false;
  /** Resolves once the sidecar's status carries the job's result. */
  private readonly result = createSignal();

  constructor(private readonly options: JobRuntimeSessionOptions) {
    this.dir = path.join(options.dataDir, 'jobs', options.jobAddress);
    this.host = new JobRuntimeHost({
      socketPath: path.join(this.dir, JOB_RUNTIME_HOST_SOCKET),
      jobAddress: options.jobAddress,
      sign: async (address) => {
        const headers = await options.sdk.authorization.generateHeaders(address, {
          includeTime: true,
        });
        return headers.get('Authorization') ?? '';
      },
      statusFile: path.join(this.dir, JOB_RUNTIME_FILES.status),
      onStatus: (status) => {
        if (status.result) this.result.resolve();
        options.onStatus?.(status);
      },
      onErrorReport: (report) => {
        if (options.onErrorReport) {
          options.onErrorReport(report);
          return;
        }
        if (!options.inline) {
          void reportError({
            ...report,
            error_message: `[job ${options.jobAddress}] ${report.error_message}`,
          });
        }
      },
    });
  }

  /**
   * The sidecar's latest status, as the socket kept it (or a sidecar of an
   * earlier release wrote it); undefined until there is one, or when what is
   * there is not one the node can read.
   */
  get status(): JobRuntimeStatus | undefined {
    const status = readJson<unknown>(path.join(this.dir, JOB_RUNTIME_FILES.status));
    return isReadableStatus(status) ? status : undefined;
  }

  /**
   * Resolves with the sidecar's last status once it has exited for good:
   * with its result, or with whatever it last wrote when it exited without
   * one too often (or was removed).
   */
  get done(): Promise<JobRuntimeStatus | undefined> {
    return this.exited ?? Promise.resolve(this.status);
  }

  /**
   * Writes the job's seed, serves the socket and starts the sidecar. On
   * failure whatever was made is removed again and the error thrown.
   */
  async start(): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true });
      // The sidecar writes here, as root with no capabilities: it cannot
      // override a directory's permissions, and it is the only thing that
      // sees this one.
      await fs.chmod(this.dir, 0o777);

      const { environment, inline, project, noSwap } = this.options;
      const seed: JobRuntimeSeed = {
        version: JOB_RUNTIME_SEED_VERSION,
        resources: environment.cacheSnapshot(),
        ...(inline
          ? {
            inline: {
              definition: inline,
              project,
              host: project,
              ...(noSwap ? { noSwap: true } : {}),
            },
          }
          : {}),
      };
      writeJsonAtomic(path.join(this.dir, JOB_RUNTIME_FILES.seed), seed);

      await this.host.listen();
      await this.startSidecar();
    } catch (error) {
      await this.remove();
      throw error;
    }
    this.follow();
  }

  /**
   * Takes over a sidecar that outlived the node's last process, running or
   * exited: serves its socket again, the requests it has been retrying
   * included, and waits for it as start() does. Its seed and what it wrote
   * since are where it left them.
   *
   * With `renew`, a sidecar still running on an older job runtime image than
   * the node's (the node was updated mid-job) is replaced by one on the
   * node's, which takes the job up from the data volume they share and the
   * operations' containers, which run on. The replacement failing is logged
   * and the job followed as it is: a sidecar that runs is not given up on.
   */
  async attach(options: { renew?: boolean } = {}): Promise<void> {
    await this.host.listen();
    if (options.renew) await this.renew();
    this.follow();
  }

  private async renew(): Promise<void> {
    const { environment, jobAddress } = this.options;
    if (!(await environment.isOutdated?.(jobAddress))) return;

    console.log(
      `The runtime of job ${jobAddress} is on an older job runtime image; replacing it with the node's`,
    );
    try {
      await this.startSidecar();
    } catch (error) {
      console.error(
        `Failed to replace the runtime of job ${jobAddress}: ${describeError(error)}`,
      );
    }
  }

  /**
   * Starts the job's sidecar on the job's directory and its data volume,
   * replacing one there is. A sidecar started where one ran before takes
   * the job up from the records the volume holds.
   */
  private startSidecar(): Promise<void> {
    const { environment, jobAddress, inline } = this.options;
    return environment.start(
      jobAddress,
      this.dir,
      inline ? 'inline' : 'onchain',
      this.options.console,
    );
  }

  /**
   * Starts the sidecar again after it went before its result: the exited
   * container as it was, or, with the container gone (removed by hand, or
   * by a runtime that auto-removed it), a new one on the same volume.
   */
  private async startAgain(): Promise<void> {
    const { environment, jobAddress } = this.options;
    if (environment.restart && (await environment.has(jobAddress))) {
      await environment.restart(jobAddress);
    } else {
      await this.startSidecar();
    }
  }

  /** Asks the sidecar to stop the job; it exits once its result is written. */
  stop(reason: StopReason): void {
    this.host.stop(reason);
  }

  /**
   * Removes the sidecar and whatever is left of the job, the socket and the
   * job's directory, after writing back what the job changed in the cache
   * records, however it ended.
   */
  async remove(): Promise<void> {
    this.removing = true;
    const { environment, jobAddress } = this.options;

    environment.writeBackCache(this.dir, jobAddress);
    try {
      await environment.remove(jobAddress);
    } catch (error) {
      console.error(
        `Failed to remove the runtime of job ${this.options.jobAddress}: ${describeError(error)}`,
      );
    }
    await this.host.close().catch(() => undefined);
    const cleaned = await safeRemoveMountTree(this.dir, { allowLazyUnmount: true });
    if (!cleaned.removed) {
      console.warn(
        `Skipped removing job directory ${this.dir}: active mounts remain (${cleaned.remainingMounts.join(', ')})`,
      );
    }
  }

  /**
   * Lets go of the job and leaves the rest where it is: the sidecar, its data
   * volume and the job's directory, its result in it. For a job whose result
   * could not be submitted: the next start takes the sidecar over and submits
   * from what it wrote, rather than run the job again.
   */
  async release(): Promise<void> {
    this.removing = true;
    await this.host.close().catch(() => undefined);
  }

  /**
   * Removes the directories of jobs nothing will come back for (left by a
   * job the node let go of, then never took over): all but `liveJob`'s.
   * What each job changed in the cache records is written back first, so the
   * volumes it made are known.
   */
  static async removeLeftovers(
    dataDir: string,
    environment: JobRuntimeEnvironment,
    liveJob?: string,
  ): Promise<void> {
    const jobs = path.join(dataDir, 'jobs');
    const entries = await fs.readdir(jobs).catch(() => [] as string[]);
    for (const job of entries) {
      if (job === liveJob) continue;
      const dir = path.join(jobs, job);
      environment.writeBackCache(dir, job);
      const cleaned = await safeRemoveMountTree(dir, { allowLazyUnmount: true });
      if (!cleaned.removed) {
        console.warn(
          `Skipped removing leftover job directory ${dir}: active mounts remain (${cleaned.remainingMounts.join(', ')})`,
        );
      }
    }
  }

  private follow(): void {
    this.exited = this.waitForExit();
  }

  /**
   * Waits for the sidecar to exit with its result. One that exits without
   * it (a crash, the runtime restarting) is started again, and one that is
   * gone without it (removed from under the node) is started anew; either
   * takes the job up from its data volume. One that keeps going is given up
   * on, and a runtime its environment does not restart (a VM) at once. Only
   * this session removing the sidecar makes it gone for good.
   */
  private async waitForExit(): Promise<JobRuntimeStatus | undefined> {
    const { environment, jobAddress } = this.options;
    const maxRestarts = environment.restart ? MAX_RUNTIME_RESTARTS : 0;
    // A result a sidecar sent before this process took the job over.
    if (this.status?.result) this.result.resolve();

    for (let restarts = 0; ; restarts++) {
      const exit = await environment.wait(jobAddress, this.result.promise);
      const status = this.status;
      if (
        this.removing ||
        status?.result ||
        exit?.exitCode === 0 ||
        restarts >= maxRestarts
      ) {
        return status;
      }

      console.error(
        exit
          ? `The runtime of job ${jobAddress} exited (${exit.exitCode}) before its result; starting it again`
          : `The runtime of job ${jobAddress} is gone before its result; starting another`,
      );
      await new Promise((resolve) => setTimeout(resolve, RUNTIME_RESTART_DELAY_MS));
      if (this.removing) return this.status;
      await this.startAgain().catch((error) =>
        console.error(`Failed to start the runtime of job ${jobAddress} again: ${describeError(error)}`),
      );
    }
  }
}

function createSignal(): Signal {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}
