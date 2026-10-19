import { EventEmitter } from 'events';
import { Readable } from 'stream';
import { createInterface } from 'readline';
import type Dockerode from 'dockerode';
import type WebSocket from 'ws';

import type { TaskLog, TaskSource, TaskStat, TaskView } from '../types.js';
import { attributeGpuStats, type GpuStat } from '../gpu/gpuStats.js';
import {
  type ContainerOrchestrationInterface,
  GROUP_LABEL,
  JOB_LABEL,
  OP_LABEL,
} from '@nosana/container-orchestrator';
import { parseLogFrames } from './parseBuffer.js';
import { parseDockerStat } from './parseDockerStat.js';
import { StatsBuffer } from '../../taskManager/loggers/StatsBuffer.js';
import { LogBuffer } from './LogBuffer.js';
import type { GpuSampler } from './gpuSampler.js';

/** What the sidecar needs from the container runtime: listings by label
 * and a handle per container (logs, stats, exec, archives). */
export type ContainerRuntime = Pick<
  ContainerOrchestrationInterface,
  'listContainersByLabels' | 'getContainer'
>;

/**
 * Where the job is, as far as the container runtime can tell: `init` before
 * any of its containers has been seen, `running` from then on. The runtime
 * cannot tell the job's end: the node deletes each operation's container as
 * soon as it exits, so a gap between operations looks the same. The job ends
 * when the node stops the sidecar.
 */
export type RuntimeStatus = 'init' | 'running';

type ParsedStat = NonNullable<ReturnType<typeof parseDockerStat>>;

/** One operation's current container and the streams followed from it. */
type OpRuntime = {
  opId: string;
  /** From the group label; the op id when a container has none. */
  group: string;
  container: Dockerode.Container;
  running: boolean;
  detached: boolean;
  logStream: NodeJS.ReadableStream | null;
  logsAttaching: boolean;
  logsFollowed: boolean;
  /** Unix seconds of the last log line, the `since` of a re-attach. */
  lastLogTimestamp: number;
  /** Trailing partial frame between chunks. */
  logRemainder: Buffer;
  statsStream: NodeJS.ReadableStream | null;
  statsAttaching: boolean;
  statsTimer: NodeJS.Timeout | null;
  /** The container's init pid and whether it was given GPUs. */
  process?: Promise<{ pid: number; gpu: boolean } | undefined>;
  /** Keeps an op's stats in order while each waits on a GPU reading. */
  statQueue: Promise<void>;
};

const DISCOVERY_INTERVAL_MS = 2000;
/** COPY of ContainerStateManager's STATS_INTERVAL_MS. */
const STATS_INTERVAL_MS = 5000;
function destroyStream(stream: NodeJS.ReadableStream | null): void {
  if (!stream) return;
  stream.removeAllListeners();
  if (stream instanceof Readable) {
    stream.destroy();
  }
}

function notServed(method: string): never {
  throw new Error(`${method} is not served by the sidecar`);
}

/** Prefer a running container, then the newest. */
function preferred(
  a: Dockerode.ContainerInfo,
  b: Dockerode.ContainerInfo,
): Dockerode.ContainerInfo {
  const aRunning = a.State === 'running';
  const bRunning = b.State === 'running';
  if (aRunning !== bRunning) return aRunning ? a : b;
  return b.Created > a.Created ? b : a;
}

/**
 * The runtime half of a job's TaskView, read from the container runtime
 * alone: container logs and stats of every operation container of the job,
 * found by its labels and re-discovered every couple of seconds so operations
 * that start later are picked up.
 *
 * Log timestamps are the container's own log time, an operation's group
 * comes from the node's group label, and stats of GPU operations carry a
 * `gpu` block. The engine half (operation status, stop, restart) throws.
 */
export class RuntimeTaskView implements TaskView {
  private readonly emitter = new EventEmitter();
  private readonly logs = new LogBuffer();
  private readonly opStatBuffers = new Map<string, StatsBuffer>();
  private readonly ops = new Map<string, OpRuntime>();
  private readonly discoveryIntervalMs: number;
  private readonly statsIntervalMs: number;
  private readonly gpu?: GpuSampler;
  private status: RuntimeStatus = 'init';
  private stopped = false;
  private discovering: Promise<void> | null = null;
  private discoveryTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly docker: ContainerRuntime,
    private readonly jobId: string,
    options: {
      gpu?: GpuSampler;
      discoveryIntervalMs?: number;
      statsIntervalMs?: number;
    } = {},
  ) {
    this.gpu = options.gpu;
    this.discoveryIntervalMs =
      options.discoveryIntervalMs ?? DISCOVERY_INTERVAL_MS;
    this.statsIntervalMs = options.statsIntervalMs ?? STATS_INTERVAL_MS;
  }

  /** Discover once, then keep re-discovering until {@link stop}. */
  async start(): Promise<void> {
    await this.discover();
    if (this.stopped) return;
    this.discoveryTimer ??= setInterval(
      () => void this.discover(),
      this.discoveryIntervalMs,
    );
  }

  stop(): void {
    this.stopped = true;
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.discoveryTimer = null;
    for (const op of this.ops.values()) this.detach(op);
    this.ops.clear();
  }

  getStatus(): RuntimeStatus {
    return this.status;
  }

  /** One pass over the job's containers. Concurrent calls share a pass. */
  discover(): Promise<void> {
    this.discovering ??= this.discoverOnce().finally(() => {
      this.discovering = null;
    });
    return this.discovering;
  }

  private async discoverOnce(): Promise<void> {
    let infos: Dockerode.ContainerInfo[];
    try {
      // Requiring the operation label keeps the job's SSH sidecars out.
      infos = await this.docker.listContainersByLabels(
        [`${JOB_LABEL}=${this.jobId}`, OP_LABEL],
        { all: true },
      );
    } catch {
      return; // The runtime is unreachable; keep what is known.
    }
    // A pass that was listing when stop() ran must not attach anything.
    if (this.stopped) return;

    const byOp = new Map<string, Dockerode.ContainerInfo>();
    for (const info of infos) {
      const opId = info.Labels?.[OP_LABEL];
      if (!opId) continue;
      const current = byOp.get(opId);
      byOp.set(opId, current ? preferred(current, info) : info);
    }

    for (const [opId, op] of this.ops) {
      if (byOp.get(opId)?.Id !== op.container.id) {
        this.detach(op);
        this.ops.delete(opId);
      }
    }

    for (const [opId, info] of byOp) {
      let op = this.ops.get(opId);
      if (!op) {
        op = this.newOp(opId, info.Id, info.Labels?.[GROUP_LABEL] || opId);
        this.ops.set(opId, op);
      }
      op.running = info.State === 'running';

      // An exited container's logs are read once; a running one's stream is
      // re-attached whenever it closed (e.g. across a restart).
      if (
        !op.logStream &&
        !op.logsAttaching &&
        (op.running || !op.logsFollowed)
      ) {
        void this.attachLogStream(op);
      }
      if (op.running && !op.statsStream && !op.statsAttaching) {
        void this.attachStatsStream(op);
      }
    }

    if (byOp.size > 0) this.status = 'running';
  }

  private newOp(opId: string, containerId: string, group: string): OpRuntime {
    return {
      opId,
      group,
      container: this.docker.getContainer(containerId),
      running: false,
      detached: false,
      logStream: null,
      logsAttaching: false,
      logsFollowed: false,
      lastLogTimestamp: 0,
      logRemainder: Buffer.alloc(0),
      statsStream: null,
      statsAttaching: false,
      statsTimer: null,
      statQueue: Promise.resolve(),
    };
  }

  private detach(op: OpRuntime): void {
    op.detached = true;
    destroyStream(op.logStream);
    op.logStream = null;
    if (op.statsTimer) clearInterval(op.statsTimer);
    op.statsTimer = null;
    destroyStream(op.statsStream);
    op.statsStream = null;
  }

  /** COPY of ContainerStateManager.attachLogStream, minus the abort wiring. */
  private async attachLogStream(op: OpRuntime): Promise<void> {
    op.logsAttaching = true;
    // Any partial frame buffered from a previous stream can never be
    // completed by this freshly re-attached stream, so start clean.
    op.logRemainder = Buffer.alloc(0);

    try {
      const stream = await op.container.logs({
        stdout: true,
        stderr: true,
        follow: true,
        timestamps: true,
        since: op.lastLogTimestamp + 1,
      });
      if (op.detached) {
        destroyStream(stream);
        return;
      }
      op.logStream = stream;
      op.logsFollowed = true;

      stream.on('data', (data: Buffer) => {
        // A single 'data' event can carry several multiplexed frames and can
        // split one frame across events. Decode every complete frame and
        // carry any partial trailing frame over to the next chunk.
        const { logs, rest } = parseLogFrames(
          Buffer.concat([op.logRemainder, data]),
        );
        op.logRemainder = rest;

        for (const { log, timestamp } of logs) {
          if (!log) continue;
          const ms = new Date(timestamp).getTime();
          if (isFinite(ms)) op.lastLogTimestamp = Math.floor(ms / 1000);
          this.logs.add({
            opId: op.opId,
            group: op.group,
            type: 'container',
            timestamp: ms,
            message: log,
          });
        }
      });

      const closed = () => {
        if (op.logStream === stream) op.logStream = null;
      };
      stream.on('end', closed);
      stream.on('close', closed);
      stream.on('error', closed);
    } catch {
      // Retried by the next discovery pass.
    } finally {
      op.logsAttaching = false;
    }
  }

  /**
   * COPY of ContainerStateManager.attachStatsStream: the peak-CPU reading of
   * every 5 s window is kept, with the container's GPU share attached.
   */
  private async attachStatsStream(op: OpRuntime): Promise<void> {
    op.statsAttaching = true;
    // A restart in place keeps the container id but not the init pid.
    op.process = undefined;

    try {
      const stream = await op.container.stats({ stream: true });
      if (op.detached) {
        destroyStream(stream);
        return;
      }
      op.statsStream = stream;

      let peakStat: ParsedStat | null = null;

      const rl = createInterface({ input: stream });
      rl.on('line', (line) => {
        try {
          const raw: Dockerode.ContainerStats = JSON.parse(line);
          const stat = parseDockerStat(raw);
          if (!stat) return;

          if (!peakStat || stat.cpu.cpu_percent > peakStat.cpu.cpu_percent) {
            peakStat = stat;
          }
        } catch {
          // A partial or malformed line carries no reading.
        }
      });

      const statsInterval = setInterval(() => {
        if (peakStat) {
          this.emitStat(op, peakStat);
          peakStat = null;
        }
      }, this.statsIntervalMs);
      op.statsTimer = statsInterval;

      const cleanup = () => {
        clearInterval(statsInterval);
        if (op.statsStream === stream) {
          op.statsStream = null;
          op.statsTimer = null;
        }
      };
      stream.on('end', cleanup);
      stream.on('close', cleanup);
      stream.on('error', cleanup);
    } catch {
      // Retried by the next discovery pass.
    } finally {
      op.statsAttaching = false;
    }
  }

  private emitStat(op: OpRuntime, stat: ParsedStat): void {
    op.statQueue = op.statQueue
      .then(async () => {
        const gpu = await this.gpuStat(op);
        this.statBuffer(op.opId).push({
          ...stat,
          opId: op.opId,
          ...(gpu ? { gpu } : {}),
        });
      })
      .catch(() => undefined);
  }

  /** The container's GPU share; none on a non-GPU container or without a reading. */
  private async gpuStat(op: OpRuntime): Promise<GpuStat | undefined> {
    if (!this.gpu) return undefined;
    op.process ??= op.container
      .inspect()
      .then((info) => ({
        pid: info.State?.Pid ?? 0,
        gpu: (info.HostConfig?.DeviceRequests ?? []).some((request) =>
          request.Capabilities?.some((set) => set.includes('gpu')),
        ),
      }))
      .catch(() => undefined);
    const container = await op.process;
    if (!container) op.process = undefined; // retry the inspect next time
    if (!container?.gpu || !(container.pid > 0)) return undefined;

    const snapshot = await this.gpu();
    return snapshot ? attributeGpuStats(snapshot, container.pid) : undefined;
  }

  private statBuffer(opId: string): StatsBuffer {
    let buffer = this.opStatBuffers.get(opId);
    if (!buffer) {
      buffer = new StatsBuffer();
      this.opStatBuffers.set(opId, buffer);
    }
    return buffer;
  }

  // --- The runtime subset of TaskView ------------------------------------

  getEventsEmitter(): EventEmitter {
    return this.emitter;
  }

  subscribe(ws: WebSocket, matcher: (log: TaskLog) => boolean): void {
    this.logs.subscribe(ws, matcher);
  }

  getLogsByOp(opId: string, limit = Infinity): TaskLog[] {
    return this.logs.getLogsByOp(opId, limit);
  }

  getLogsByGroup(group: string, limit = Infinity): TaskLog[] {
    return this.logs.getLogsByGroup(group, limit);
  }

  getAllLogs(limit = Infinity): TaskLog[] {
    return this.logs.getAllLogs(limit);
  }

  /** COPY of statsManager.queryStats. */
  queryStats(start?: number, end?: number, intervalMs?: number): TaskStat[] {
    return Array.from(this.opStatBuffers.values()).flatMap((b) =>
      b.query(start, end, intervalMs),
    );
  }

  /** COPY of statsManager.getLatestStatPerOp. */
  getLatestStatPerOp(since: number): TaskStat[] {
    return Array.from(this.opStatBuffers.values())
      .map((b) => b.latest())
      .filter((s): s is TaskStat => s !== undefined && s.timestamp > since);
  }

  // --- The engine half: the node serves these ----------------------------

  getOperationsStatus(): never {
    return notServed('getOperationsStatus');
  }

  getOperationStatus(): never {
    return notServed('getOperationStatus');
  }

  getGroupStatus(): never {
    return notServed('getGroupStatus');
  }

  getCurrentGroupStatus(): never {
    return notServed('getCurrentGroupStatus');
  }

  getCurrentGroup(): never {
    return notServed('getCurrentGroup');
  }

  async stopTaskManagerOperation(): Promise<never> {
    return notServed('stopTaskManagerOperation');
  }

  async stopTaskManagerGroupOperations(): Promise<never> {
    return notServed('stopTaskManagerGroupOperations');
  }

  async restartTaskManagerOperation(): Promise<never> {
    return notServed('restartTaskManagerOperation');
  }

  async restartTaskManagerGroupOperations(): Promise<never> {
    return notServed('restartTaskManagerGroupOperations');
  }
}

/** The sidecar's one job, as a TaskSource. */
export function runtimeTaskSource(
  jobId: string,
  view: RuntimeTaskView,
): TaskSource {
  return { get: (id) => (id === jobId ? view : undefined) };
}
