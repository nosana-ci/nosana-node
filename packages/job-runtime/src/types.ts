import type { EventEmitter } from 'events';
import type { IncomingHttpHeaders } from 'http';
import type { Duplex } from 'stream';
import type WebSocket from 'ws';
import type { Request } from 'express';
import type { PublicKey, PublicKeyInitData } from '@solana/web3.js';
import type { Flow, FlowState } from '@nosana/sdk';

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
  project: PublicKeyInitData;
  timeout: number;
  node: string;
}

/** Read-only onchain job lookup (e.g. `sdk.jobs`). Needs no keys. */
export interface JobChainResolver {
  get(jobAddress: string): Promise<JobAccountView | null>;
}

/** Signature validation (e.g. `sdk.authorization`). Validation-only — the
 * server side never generates headers, so no wallet is required. */
export interface AuthValidator {
  validate(
    authHeader: string,
    options: { publicKey: PublicKey; expected_message?: string },
  ): boolean;
  validateHeader(
    headers: IncomingHttpHeaders,
    options: {
      key: string;
      expiry: number;
      publicKey: PublicKey;
      expected_message?: string;
    },
  ): boolean;
}

/** The job's flow records (the node's `NodeRepository`). */
export interface FlowStore {
  getFlow(id: string): Flow | undefined;
  getFlowState(id: string): FlowState | undefined;
}

export type LogType = 'container' | 'info' | 'error';

/** GPU load and VRAM, in the same units as a container's `memory` stat. */
export interface GpuFigures {
  gpu_percent: number;
  memory_usage: number;
  memory_limit: number;
  memory_percent: number;
}

export interface TaskStat {
  opId: string;
  timestamp: number;
  cpu: {
    cpu_percent: number;
  };
  memory: {
    memory_usage: number;
    memory_limit: number;
    memory_percent: number;
  };
  disk: {
    read: number;
    write: number;
  };
  network: {
    received: number;
    sent: number;
  };
  /**
   * The container's share of the node's GPUs, attributed by the processes it
   * owns. Only on GPU operations, and absent when the reading is unavailable.
   * Memory is in MiB (usage) and GiB (limit), like `memory`. Only the job API
   * sidecar fills it in; the node's stats never carry it.
   */
  gpu?: GpuFigures & { devices: Array<GpuFigures & { index: number }> };
}

export interface TaskLog {
  opId: string;
  /** The operation's group (its id when the job set none). */
  group: string;
  type: LogType;
  /**
   * Epoch ms, strictly increasing within one server. The node stamps the time
   * it received the line; the job runtime sidecar the container's own log time.
   */
  timestamp: number;
  message: any;
}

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
  flows: FlowStore;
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
  /** Web terminal behind WS `/terminal`. Absent → refused. */
  terminal?: JobTerminalPort;
  /** The cluster a terminal grant must name ('mainnet' | 'devnet'). Absent →
   * WS `/terminal` refused. */
  network?: string;
  /** The node a terminal grant must name. Absent → the job's assigned node
   * (`job.node`). */
  nodeAddress?: string;
}

/**
 * The two route groups. `engine` needs the host's task manager and flow
 * records (info, results, job definition, operations, endpoints, stop, node
 * log and state streams); `runtime` needs only the container runtime (stats,
 * container logs, terminal, SSH keys).
 */
export type JobRuntimeGroup = 'engine' | 'runtime';

export interface JobRuntimeGroupOptions {
  /** The route groups to serve. Default: both. */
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
