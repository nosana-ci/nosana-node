import type { JobRuntimeConsole, JobRuntimeKind } from '@nosana/job-runtime/host';

/**
 * Where a job's runtime runs, as the node sees it: it starts the runtime on
 * the job's directory, takes over the one a previous node process left,
 * waits for it to exit and removes it with whatever is left of the job.
 * JobRuntimeSession drives it; the node's composition roots (Node,
 * `nosana node run`) choose it. ContainerJobRuntime runs the runtime as a
 * sidecar container beside the node, VmJobRuntime in a VM.
 */
export interface JobRuntimeEnvironment {
  /**
   * Whether the runtime shares the node's image and volume cache, so what it
   * changed there (`resources.json`) is written back to the node's records.
   */
  readonly keepsCache: boolean;

  /**
   * Whether a runtime that exits before its result is started again (a
   * sidecar container), or its exit is the job's end (a VM: the workload
   * cannot bring the VM down from its container).
   */
  readonly restartsRuntime: boolean;

  /**
   * Readies what the next job's runtime starts from (the runtime image),
   * before each job loop.
   */
  prepare(): Promise<void>;

  /**
   * Removes what earlier runtimes of this node left behind, for every job but
   * `liveJob`, which this node still runs.
   */
  sweep(liveJob?: string): Promise<void>;

  /**
   * Starts the job's runtime on `hostDir`, the job's directory, replacing
   * one there is; one started where one ran before takes the job up again.
   */
  start(
    jobAddress: string,
    hostDir: string,
    kind: JobRuntimeKind,
    consoleOutput?: JobRuntimeConsole,
  ): Promise<void>;

  /** Whether the job has a runtime, running or exited, to take over. */
  has(jobAddress: string): Promise<boolean>;

  /** Whether the job's running runtime is older than the one the node starts. */
  isOutdated(jobAddress: string): Promise<boolean>;

  /** Waits for the job's runtime to exit: its exit code, undefined once gone. */
  wait(jobAddress: string): Promise<{ exitCode: number } | undefined>;

  /** Starts the job's exited runtime again, as it was. */
  restart(jobAddress: string): Promise<void>;

  /** Removes the job's runtime and whatever else of the job is left. */
  remove(jobAddress: string): Promise<void>;

  /** Where the job's runtime serves its job API; undefined while it is not running. */
  url(jobAddress: string): Promise<string | undefined>;

  /**
   * Follows the console of the job's runtime from its start as it runs,
   * handing what it writes to `read` (for `nosana node run`). Answers what
   * stops following, or undefined when there is nothing to follow.
   */
  output(
    jobAddress: string,
    read: (stream: 'stdout' | 'stderr', text: string) => void,
  ): Promise<(() => void) | undefined>;
}
