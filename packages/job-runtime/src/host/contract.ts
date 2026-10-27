import type { FlowState, JobDefinition } from '@nosana/kit';
import { describeError } from '@nosana/common';

import type { StopReason } from '../taskManager/stopReasons.js';
import type { ResourceCacheSnapshot } from '../resources/records.js';

/**
 * What passes between the node and a job's runtime sidecar. The node knows the
 * job and nothing else: the sidecar resolves it (onchain, IPFS, logistics),
 * pulls its images and downloads its resources, runs it, pins its result and
 * exits. The two meet in a per-job directory the node makes and the sidecar
 * has bind-mounted:
 *
 * - the node writes the {@link JobRuntimeSeed} before the sidecar starts;
 * - the sidecar keeps its {@link JobRuntimeStatus} there, the last one
 *   carrying its result, and what it changed in the cache records
 *   (ResourceCacheChanges), each as it happens;
 * - the node serves a unix socket there for the two things that need it
 *   live: its signature on the job address, and the job's stop.
 *
 * Neither needs the other up to make progress: the files and the sidecar's
 * container outlive either process. Nothing the sidecar sends can point the
 * socket at another job.
 */

/**
 * A job's sidecar container is `<prefix><job address>`, which is also its
 * name on the gateway network, and its data volume.
 */
export const JOB_RUNTIME_CONTAINER_PREFIX = 'job-runtime-';

/** The port the sidecar serves the job API on, inside the gateway network. */
export const JOB_RUNTIME_PORT = 8080;

/** Where the sidecar's data volume (its records of the job) is mounted. */
export const JOB_RUNTIME_DATA_DIR = '/nosana-job-runtime';

/** The uid and gid the sidecar image runs as (its `node` user, never root). */
export const JOB_RUNTIME_UID = 1000;
export const JOB_RUNTIME_GID = 1000;

/**
 * What the sidecar runs. An `onchain` job it resolves itself from its
 * address, serving its poster the job API and pinning its result. An `inline`
 * run (the node's market benchmark, `nosana node run`) has no job onchain and
 * no poster: the node hands it the definition in the seed and takes the
 * finished flow state back whole, nothing pinned.
 */
export type JobRuntimeKind = 'onchain' | 'inline';

/**
 * What the sidecar's console (the container's log) carries: its phases as
 * lines of text, or, for `nosana node run`, which renders them with the
 * node's spinners and progress bars, each job-log entry as a JSON line
 * marked with {@link JOB_RUNTIME_LOG_ENTRY_MARK}. Other lines stay text.
 */
export type JobRuntimeConsole = 'text' | 'entries';

/** Starts a console line that is a job-log entry (ASCII record separator). */
export const JOB_RUNTIME_LOG_ENTRY_MARK = '\u001e';

/** The job's directory, as the sidecar has it bind-mounted. */
export const JOB_RUNTIME_HOST_DIR = '/nosana-host';
export const JOB_RUNTIME_HOST_SOCKET = 'host.sock';

/** The files in the job's directory. */
export const JOB_RUNTIME_FILES = {
  /** {@link JobRuntimeSeed}, from the node. */
  seed: 'seed.json',
  /** {@link JobRuntimeStatus}, from the sidecar. */
  status: 'status.json',
  /** ResourceCacheChanges, from the sidecar. */
  resources: 'resources.json',
} as const;

/**
 * The versions of the files in the job's directory that carry one. A reader
 * takes any version up to its own and refuses a newer one, whose meaning it
 * cannot know: a node keeps reading what an older sidecar wrote (it takes
 * over a running one after it restarts, maybe upgraded), and a sidecar
 * refuses a seed from a node newer than itself rather than misread it.
 *
 * The status has none: the node reads only a few of its fields and checks
 * their shape instead, a status it cannot read counting as none. A change to
 * what a field means would add one, its absence meaning the format of today.
 */
export const JOB_RUNTIME_SEED_VERSION = 1;
/** The version of the cache changes (ResourceCacheChanges) the sidecar writes. */
export const RESOURCE_CHANGES_VERSION = 1;

/** Whether a file's `version` is one a reader at `current` can read. */
export function isKnownVersion(version: unknown, current: number): boolean {
  return Number.isInteger(version) && (version as number) >= 1 && (version as number) <= current;
}

/** What the sidecar starts from. */
export interface JobRuntimeSeed {
  version: number;
  /** The node's cache records as the job starts. */
  resources: ResourceCacheSnapshot;
  /** An inline run's definition; absent for an onchain job. */
  inline?: InlineJob;
}

export const JOB_RUNTIME_HOST_PATHS = {
  /**
   * GET → {@link SignAuthResponse}: a fresh authorization header the node
   * wallet signed for the job address (time included). Takes no input, so the
   * sidecar cannot choose what is signed.
   */
  signAuth: '/sign-auth',
  /**
   * GET → {@link StopRequest}, held open until the node wants the job stopped
   * (expiry, a stop onchain, the node quitting). Answered at once when it
   * already does.
   */
  stop: '/stop',
} as const;

/** An inline run: its definition, and who it runs for and on. */
export interface InlineJob {
  definition: JobDefinition;
  /** Surfaced to workloads as %%global.project%%; the node's own address. */
  project: string;
  /** Surfaced to workloads as %%global.host%%. */
  host: string;
}

export interface SignAuthResponse {
  authorization: string;
}

export interface StopRequest {
  reason: StopReason;
}

/** Coarse lifecycle phase the node acts on, derived from the flow status. */
export type JobRuntimePhase = 'running' | 'success' | 'failed' | 'stopped';

/** One operation, without its logs. */
export interface JobRuntimeOpSummary {
  operationId: string | null;
  status: string | null;
  exitCode: number | null;
  /** Messages of the errors recorded against the op, oldest first. */
  errors: string[];
}

/**
 * Where the finished result went: for an onchain job, the hash the sidecar
 * pinned, which the node submits onchain, or why it could not pin one; for an
 * inline run, the flow state itself.
 */
export interface JobRuntimeResult {
  ipfsHash?: string;
  state?: FlowState;
  error?: string;
}

export interface JobRuntimeStatus {
  phase: JobRuntimePhase;
  /** Raw flow status (`init`/`running`/`success`/`failed`/`stopped`/...). */
  status: string;
  /** True until the job is over: until `result` is set. */
  running: boolean;
  /** Overall exit code once terminal; null while still running. */
  exitCode: number | null;
  opStates: JobRuntimeOpSummary[];
  /** Flow-level error messages (a resolution or logistics failure). */
  errors: string[];
  startTime: number | null;
  endTime: number | null;
  /**
   * Set once the sidecar has tried to pin the result, which is the last thing
   * it does. The job is finished for the node when this is set.
   */
  result?: JobRuntimeResult;
}

/**
 * Error records as plain messages. Op errors are `{event, message}` objects;
 * flow errors are whatever was recorded (a string, an Error, an object).
 */
function describeErrors(errors: unknown[] | undefined): string[] {
  return (errors ?? []).map(describeError);
}

/**
 * The one line that best explains a terminal status: the first error of the
 * first op that recorded one, else the first flow-level error.
 */
export function describeFailure(status: JobRuntimeStatus): string | undefined {
  for (const op of status.opStates) {
    const message = op.errors[0];
    if (message) return `${op.operationId ?? 'op'}: ${message}`;
  }
  return status.errors[0];
}

/**
 * A flow state as the node sees it.
 *
 * - The job is over once its `result` is there, which the sidecar sets last.
 * - The phase is `running` until the task manager stamps `endTime` at a
 *   terminal state, and while the result is delivered to the poster.
 * - The overall `exitCode` is 0 on success, the first non-zero op exit on
 *   failure (falling back to 1), and 0 for a stop with no failed op.
 */
export function deriveJobRuntimeStatus(
  flow: FlowState | undefined,
  result?: JobRuntimeResult,
): JobRuntimeStatus {
  const rawStatus = flow?.status ?? 'init';
  const going =
    !flow || flow.endTime == null || rawStatus === 'waiting-for-result';

  let phase: JobRuntimePhase;
  if (going) {
    phase = 'running';
  } else if (rawStatus === 'success') {
    phase = 'success';
  } else if (rawStatus === 'stopped' || rawStatus === 'restart') {
    phase = 'stopped';
  } else {
    phase = 'failed';
  }

  const opStates: JobRuntimeOpSummary[] = (flow?.opStates ?? []).map((op) => ({
    operationId: op.operationId,
    status: op.status,
    exitCode: op.exitCode,
    errors: describeErrors(op.errors),
  }));

  let exitCode: number | null = null;
  if (!going) {
    if (phase === 'success') {
      exitCode = 0;
    } else {
      const failingOp = opStates.find(
        (op) => op.exitCode != null && op.exitCode !== 0,
      );
      exitCode = failingOp?.exitCode ?? (phase === 'stopped' ? 0 : 1);
    }
  }

  return {
    phase,
    status: rawStatus,
    running: result === undefined,
    exitCode,
    opStates,
    errors: describeErrors(flow?.errors),
    startTime: flow?.startTime ?? null,
    endTime: flow?.endTime ?? null,
    ...(result ? { result } : {}),
  };
}

/**
 * The result the node pins itself when the sidecar could not: the outcome
 * from the last status, without the poster's op results or logs, which the
 * node never had.
 */
export function outcomeOnlyResult(status: JobRuntimeStatus): FlowState {
  return {
    status: status.status,
    startTime: status.startTime ?? 0,
    endTime: status.endTime,
    opStates: [],
    errors: [
      ...status.errors,
      ...(status.result?.error ? [status.result.error] : []),
    ],
  };
}
