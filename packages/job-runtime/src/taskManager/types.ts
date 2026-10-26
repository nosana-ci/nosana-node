/** The log and stat records a task manager collects per operation. A leaf
 * module: the API types reuse these without pulling in the TaskManager class. */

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
