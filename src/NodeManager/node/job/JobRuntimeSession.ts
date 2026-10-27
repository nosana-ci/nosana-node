import fs from 'fs/promises';
import path from 'path';
import type { JobDefinition, NosanaClient } from '@nosana/kit';
import { describeError } from '@nosana/common';
import {
  isKnownVersion,
  isReadableStatus,
  JOB_RUNTIME_FILES,
  JOB_RUNTIME_HOST_SOCKET,
  JOB_RUNTIME_SEED_VERSION,
  RESOURCE_CHANGES_VERSION,
  readJson,
  writeJsonAtomic,
  type JobRuntimeConsole,
  type JobRuntimeSeed,
  type JobRuntimeStatus,
  type StopReason,
} from '@nosana/job-runtime/host';
import type { ResourceCacheChanges } from '@nosana/job-runtime/resources';

import type { ResourceManager } from '../resource/resourceManager.js';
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
  /** The node's image and resource cache: the seed's records, and what the job changed in them. */
  resourceManager: ResourceManager;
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
  /** The sidecar's status as it sends it, while the socket is served. */
  onStatus?: (status: JobRuntimeStatus) => void;
  /** What the sidecar's console carries (see JobRuntimeConsole). */
  console?: JobRuntimeConsole;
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
      onStatus: options.onStatus,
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

      const { resourceManager, inline, project } = this.options;
      const seed: JobRuntimeSeed = {
        version: JOB_RUNTIME_SEED_VERSION,
        // A runtime that keeps no cache (a VM's dies with its overlay) starts
        // from none.
        resources: this.options.environment.keepsCache
          ? resourceManager.jobCacheSnapshot()
          : { images: {}, volumes: {}, marketImages: [], marketVolumes: [] },
        ...(inline ? { inline: { definition: inline, project, host: project } } : {}),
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
    if (!(await environment.isOutdated(jobAddress))) return;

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
    if (await environment.has(jobAddress)) {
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

    if (this.options.environment.keepsCache) {
      writeBackCacheChanges(this.dir, this.options.resourceManager, this.options.jobAddress);
    }

    try {
      await this.options.environment.remove(this.options.jobAddress);
    } catch (error) {
      console.error(
        `Failed to remove the runtime of job ${this.options.jobAddress}: ${describeError(error)}`,
      );
    }
    await this.host.close().catch(() => undefined);
    await fs.rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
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
    resourceManager: ResourceManager,
    liveJob?: string,
  ): Promise<void> {
    const jobs = path.join(dataDir, 'jobs');
    const entries = await fs.readdir(jobs).catch(() => [] as string[]);
    for (const job of entries) {
      if (job === liveJob) continue;
      const dir = path.join(jobs, job);
      if (environment.keepsCache) writeBackCacheChanges(dir, resourceManager, job);
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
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
    const maxRestarts = environment.restartsRuntime ? MAX_RUNTIME_RESTARTS : 0;

    for (let restarts = 0; ; restarts++) {
      const exit = await environment.wait(jobAddress);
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

/**
 * Writes what the job in `dir` changed in the cache records back to the
 * node's. Whole or not at all: changes of a version the node does not know
 * are left out of the records rather than half applied.
 */
function writeBackCacheChanges(
  dir: string,
  resourceManager: ResourceManager,
  jobAddress: string,
): void {
  const changes = readJson<ResourceCacheChanges>(path.join(dir, JOB_RUNTIME_FILES.resources));
  if (changes && isKnownVersion(changes.version, RESOURCE_CHANGES_VERSION)) {
    resourceManager.applyJobCacheChanges(changes);
  } else if (changes) {
    console.error(
      `Ignoring the cache changes of job ${jobAddress}: version ` +
        `${String(changes.version)}, this node reads up to ${RESOURCE_CHANGES_VERSION}`,
    );
  }
}
