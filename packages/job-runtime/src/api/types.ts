import type { EventEmitter } from 'events';
import type { Duplex } from 'stream';
import type WebSocket from 'ws';
import type { Request } from 'express';
import type {
  Address,
  Flow,
  FlowState,
  JobDefinition,
  NosanaAuthorization,
  S3VolumeDefinition,
} from '@nosana/kit';

import type {
  MountedVolumeOpView,
  MountedVolumeView,
} from '../provider/cloudVolumes/volumeAttachments.js';
import type { UnmountVolumeResult } from '../provider/rclone/rcloneConfig.js';

/**
 * The job-facing API surface, extracted behind ports so the same routes,
 * middlewares and WebSocket protocol can be served by any composition host.
 * The package never reaches into the host: everything it reads or drives
 * arrives through {@link JobRuntimeDeps}. Paths are relative to wherever the host
 * mounts the handler (the node mounts it at `/job/:jobId`).
 */

/** The minimal onchain job view auth needs: owner key + timeout for expiry,
 * and the assigned node a terminal grant must name. */
export interface JobAccountView {
  project: Address;
  timeout: number;
  node: string;
}

/** Read-only onchain job lookup (e.g. `kit.jobs`). Needs no keys. */
export interface JobChainResolver {
  get(jobAddress: string): Promise<JobAccountView | null>;
}

/** Signature validation: the kit's `validate` and `validateHeaders`.
 * Validation-only — the server side never generates headers, so no wallet is
 * required. */
export type AuthValidator = Pick<
  NosanaAuthorization,
  'validate' | 'validateHeaders'
>;

/** The job's flow records, read-only (the node's `NodeRepository`). */
export interface FlowReader {
  getFlow(id: string): Flow | undefined;
  getFlowState(id: string): FlowState | undefined;
}

import type {
  DownloadTokenGrant,
  DownloadTokenStore,
} from './files/downloadTokens.js';
import type { ContainerFilesPort } from './files/types.js';

export type {
  ContainerFilesPort,
  DownloadTokenGrant,
  DownloadTokenStore,
};

import type {
  GpuFigures,
  LogType,
  TaskLog,
  TaskStat,
} from '../taskManager/types.js';

export type { GpuFigures, LogType, TaskLog, TaskStat };

type OperationsStatus = Record<string, string | null>;

/** The part of a running job's task manager the routes read and drive. */
export interface TaskView {
  getOperationsStatus(): OperationsStatus;
  getOperationStatus(opId: string): OperationsStatus | undefined;
  getGroupStatus(group: string): OperationsStatus | undefined;
  getCurrentGroupStatus(): OperationsStatus;
  getCurrentGroup(): string | undefined;
  getEventsEmitter(): EventEmitter;
  subscribe(ws: WebSocket, matcher: (log: TaskLog) => boolean): void;
  /** `limit`: at most this many of the newest lines; all without one. */
  getLogsByOp(opId: string, limit?: number): TaskLog[];
  getLogsByGroup(group: string, limit?: number): TaskLog[];
  getAllLogs(limit?: number): TaskLog[];
  queryStats(start?: number, end?: number, intervalMs?: number): TaskStat[];
  getLatestStatPerOp(since: number): TaskStat[];
  stopTaskManagerOperation(group: string, opId: string): Promise<void>;
  stopTaskManagerGroupOperations(group: string): Promise<void>;
  restartTaskManagerOperation(group: string, opId: string): Promise<void>;
  restartTaskManagerGroupOperations(group: string): Promise<void>;
}

/** Live task lookup (the shape of `TaskManagerRegistry`). */
export interface TaskSource {
  get(jobId: string): TaskView | undefined;
}

/** A per-job WebSocket stream (log or state) the host feeds. */
export interface StreamSource {
  subscribe(ws: WebSocket, jobId: string): void;
  unsubscribe(ws: WebSocket): void;
}

/** A job's SSH key grant: the key, plus its ISO 8601 UTC expiry if it has one. */
export interface SshKeyGrantView {
  sshPublicKey: string;
  expiresAt?: string;
}

export type { MountedVolumeOpView, MountedVolumeView, UnmountVolumeResult };

/** Op attachment entry for `POST /volumes`. */
export type MountVolumeOpRequest = {
  id: string;
  /**
   * Absolute path in the op's container where it sees the volume, mounted over
   * whatever is there: not `/`, and not on, over or under `/proc`, `/sys` or
   * `/dev`.
   */
  target: string;
  /** Mount read-only inside this op when `true` (defaults to `false`). */
  readonly?: boolean;
};

/**
 * Request payload for dynamically mounting a volume via `POST /volumes`.
 * `volume` matches an entry in top-level `jobDefinition.volumes`.
 */
export type MountVolumeRequest = {
  name: string;
  volume: S3VolumeDefinition;
  ops: MountVolumeOpRequest[];
};

/** Outcome of `POST /volumes`: `alreadyMounted` when the volume was already there as asked. */
export type MountVolumeResult = {
  volume: MountedVolumeView;
  alreadyMounted: boolean;
};

/** A volume an operation's job definition mounts in its container, and where. */
/** A volume an operation's definition mounts; `cloud` when it is the job's S3 volume of that name. */
export type OpDefinitionVolume = { name: string; dest: string; cloud: boolean };

/**
 * The active job definition's `container/run` operations, which can have
 * volumes mounted live, each with the volumes its definition mounts.
 */
export type MountVolumeOpContext = {
  opVolumes: ReadonlyMap<string, readonly OpDefinitionVolume[]>;
};

/**
 * The cloud volumes of a running job, behind `/volumes` and `/volumes/:name`.
 * Errors carrying a numeric `status` (e.g. 400 invalid spec, 404 not mounted,
 * 409 conflict) are answered with that status; any other error is a 502.
 */
export interface JobVolumesPort {
  mount(request: unknown, opContext: MountVolumeOpContext): Promise<MountVolumeResult>;
  list(): Promise<MountedVolumeView[]>;
  unmount(name: string): Promise<UnmountVolumeResult>;
}

/**
 * Key management for a job's SSH sidecars (the host's Provider). Errors
 * carrying a numeric `status` (e.g. 404 inactive job, 503 SSH not enabled)
 * are answered with it; any other error is a 502.
 */
export interface SshAccessPort {
  authorize(
    jobId: string,
    sshPublicKey: string,
    expiresAt?: string,
  ): Promise<void>;
  list(jobId: string): Promise<SshKeyGrantView[]>;
  revoke(jobId: string, sshPublicKey: string): Promise<void>;
}

/** An interactive PTY exec in one of the job's containers. */
export interface JobTerminalSession {
  stream: Duplex;
  resize: (size: { cols?: number; rows?: number }) => Promise<void>;
  inspectExitCode: () => Promise<number | null>;
  close: () => void;
}

/** Opens a terminal session for a job (the host's Provider). `op` narrows it
 * to one operation's container. */
export type JobTerminalPort = (
  jobId: string,
  options: { op?: string; cols?: number; rows?: number },
) => Promise<JobTerminalSession>;

/**
 * Everything the job API needs from its composition host. Events carried on
 * `events` (the api-listen flow + stop): 'job-definition' `{jobDefinition, id}`,
 * 'job-result' `{id}`, 'stop-job' `id`.
 */
export interface JobRuntimeDeps {
  flows: FlowReader;
  tasks: TaskSource;
  chainJobs: JobChainResolver;
  auth: AuthValidator;
  events: EventEmitter;
  /** Backing stream for WS `/log`. Absent → `/log` subscriptions are refused. */
  logStream?: StreamSource;
  /** Backing stream for WS `/status`. Absent → `/status` refused. */
  stateStream?: StreamSource;
  /** Service tunnel status for `GET /endpoints`. Absent → 'UNKNOWN'. */
  serviceStatus?: (jobId: string) => string;
  /** SSH key management behind `/ssh/*`. Absent → 503. */
  ssh?: SshAccessPort;
  /** Dynamic cloud volume management behind `/volumes*`. Absent → 503. */
  volumes?: JobVolumesPort;
  /** Container filesystem operations behind `/files*`. Absent → 503. */
  files?: ContainerFilesPort;
  /** Optional download-token store override for `/files/download*` (mainly tests). */
  fileDownloadTokens?: DownloadTokenStore;
  /** Web terminal behind WS `/terminal`. Absent → refused. */
  terminal?: JobTerminalPort;
  /** The cluster a terminal grant must name ('mainnet' | 'devnet'). Absent →
   * WS `/terminal` refused. */
  network?: string;
  /** The node a terminal grant must name. Absent → the job's assigned node
   * (`job.node`). */
  nodeAddress?: string;
  /** The node's configured TEE runtime (e.g. 'SEV-SNP'), if any. */
  teeRuntime?: string;
  /**
   * Replaces a running job's definition mid-job (`POST /job-definition`) with
   * one the route has already validated. Throws synchronously, before any
   * container is stopped, an error with an HTTP `status` (409) when the job
   * cannot take an update.
   */
  updateJobDefinition?: (
    jobDefinition: JobDefinition,
  ) => Promise<void> | void;
}

/**
 * The route groups. `engine` needs the host's task manager and flow records
 * (info, results, job definition, operations, endpoints, stop, node log and
 * state streams); `runtime` needs only the container runtime (stats, container
 * logs, terminal, SSH keys); `volumes` (`/volumes`, `/volumes/:name`) and
 * `files` (`/files*`) are Job-API-only route groups not served under the
 * deprecated `/job/:jobId` node API prefix.
 */
export type JobRuntimeGroup = 'engine' | 'runtime' | 'volumes' | 'files';

export interface JobRuntimeGroupOptions {
  /** The route groups to serve. Default: all. */
  groups?: JobRuntimeGroup[];
}

/** Resolve which job a request addresses; `undefined` falls through to the
 * host app's other routes. */
export type ResolveJobId = (req: Request) => string | undefined;

/** Express request with the job API context attached by the router. */
export type JobRuntimeRequest<
  Params = Record<string, string>,
  Body = object,
> = Request<Params, object, Body> & {
  jobRuntime?: {
    jobId: string;
    deps: JobRuntimeDeps;
    /** Set when `GET /files/download` authenticated via a single-use token. */
    fileDownloadGrant?: DownloadTokenGrant;
  };
};

/** Body of the WS subscribe message (`{path, header, body}` protocol). */
export type WSBody = {
  jobAddress: string;
  /** WS `/flog`: one group's logs. */
  group?: string;
  opId?: string;
  type?: string;
  /** WS `/flog`: only replay logs written after this epoch-millisecond mark. */
  since?: number;
  /** WS `/flog`: replay at most this many of the newest lines (default
   * 5000). */
  limit?: number;
};
