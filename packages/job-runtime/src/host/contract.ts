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
 * - the sidecar keeps what it changed in the cache records
 *   (ResourceCacheChanges) there, as it happens;
 * - the node serves a unix socket there for what needs it live: its
 *   signature on the job address, the job's stop, and the sidecar's
 *   {@link JobRuntimeStatus}, the last one carrying its result, which the
 *   node keeps in the directory.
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

/** Prefix for ephemeral per-job rclone VFS cache volumes (`rclone-cache-<jobId>-<mountId>`). */
export const RCLONE_CACHE_VOLUME_PREFIX = 'rclone-cache-';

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
  /**
   * {@link JobRuntimeStatus}, written by the node from what the sidecar sent
   * it (JOB_RUNTIME_HOST_PATHS.status). A sidecar of an earlier release wrote
   * it itself, which a node taking it over reads the same.
   */
  status: 'status.json',
  /** ResourceCacheChanges, from the sidecar. */
  resources: 'resources.json',
  /** The workloads' seccomp profile, from the sidecar, for podman. */
  seccomp: 'seccomp.json',
} as const;

/**
 * The versions of the files in the job's directory that carry one. A reader
 * takes any version up to its own and refuses a newer one, whose meaning it
 * cannot know: a node keeps reading what an older sidecar wrote (it takes
 * over a running one after it restarts, maybe upgraded), and a sidecar
 * refuses a seed from a node newer than itself rather than misread it.
 *
 * The status has none: the node reads only a few of its fields and checks
 * their shape instead ({@link isReadableStatus}), as it receives one and as
 * it reads the file, a status it cannot read counting as none. A change to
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
  /**
   * PUT {@link JobRuntimeStatus} → 204: the sidecar's status, at most once a
   * second while the job runs, the last one carrying its result. The node
   * checks its shape ({@link isReadableStatus}), answers 400 to one it cannot
   * read, and keeps it in the job's directory (JOB_RUNTIME_FILES.status).
   */
  status: '/status',
  /**
   * POST {@link JobRuntimeErrorReport} → 204: best-effort sanitized raw
   * diagnostic error forwarded by the node to the host-manager errors API.
   */
  error: '/error',
} as const;

/** An inline run: its definition, and who it runs for and on. */
export interface InlineJob {
  definition: JobDefinition;
  /** Surfaced to workloads as %%global.project%%; the node's own address. */
  project: string;
  /** Surfaced to workloads as %%global.host%%. */
  host: string;
  /**
   * Keeps every operation's container out of swap, so nothing a workload
   * holds in memory is written to the host's disk.
   */
  noSwap?: boolean;
}

export interface SignAuthResponse {
  authorization: string;
}

export interface StopRequest {
  reason: StopReason;
}

/** Diagnostic error sent by the sidecar to the node for forwarding to host-manager `/errors/report`. */
export interface JobRuntimeErrorReport {
  error_type: string;
  error_name: string;
  error_message: string;
  error_stack: string;
}

/** Validates the shape of a diagnostic error report received on `JOB_RUNTIME_HOST_PATHS.error`. */
export function isJobRuntimeErrorReport(value: unknown): value is JobRuntimeErrorReport {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<Record<keyof JobRuntimeErrorReport, unknown>>;
  return (
    typeof candidate.error_type === 'string' &&
    candidate.error_type.length > 0 &&
    typeof candidate.error_name === 'string' &&
    typeof candidate.error_message === 'string' &&
    typeof candidate.error_stack === 'string'
  );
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
 * Whether a status has what the node reads of it in the shape it reads it:
 * the outcome, the ops (the benchmark's progress) and, once there, the
 * result. A status has no version (see JOB_RUNTIME_SEED_VERSION); one an
 * older sidecar wrote reads the same.
 */
export function isReadableStatus(value: unknown): value is JobRuntimeStatus {
  if (typeof value !== 'object' || value === null) return false;
  const status = value as Partial<Record<keyof JobRuntimeStatus, unknown>>;
  if (
    typeof status.status !== 'string' ||
    !Array.isArray(status.errors) ||
    !Array.isArray(status.opStates)
  ) {
    return false;
  }
  if (status.result === undefined) return true;
  if (typeof status.result !== 'object' || status.result === null) return false;
  const { ipfsHash, error } = status.result as Record<string, unknown>;
  return (
    (ipfsHash === undefined || typeof ipfsHash === 'string') &&
    (error === undefined || typeof error === 'string')
  );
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
