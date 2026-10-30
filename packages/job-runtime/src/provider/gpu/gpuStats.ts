import type { TaskStat } from '../../taskManager/types.js';

export type GpuStat = NonNullable<TaskStat['gpu']>;

export type GpuDevice = {
  index: number;
  /** Whole-device utilisation, percent. */
  utilization: number;
  memoryUsedMiB: number;
  memoryTotalMiB: number;
};

/** `nvidia-smi` arguments for the per-device figures, one CSV line per GPU. */
export const GPU_QUERY_ARGS = [
  '--query-gpu=index,uuid,utilization.gpu,memory.used,memory.total',
  '--format=csv,noheader,nounits',
];

function toNumber(value: string | undefined): number {
  const parsed = Number(value?.trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

/** The devices from {@link GPU_QUERY_ARGS} output; `[N/A]` figures read as 0. */
export function parseGpuDevices(output: string): Map<string, GpuDevice> {
  const devices = new Map<string, GpuDevice>();
  for (const line of output.split(/\r?\n/)) {
    const [index, uuid, utilization, memoryUsed, memoryTotal] = line
      .split(',')
      .map((field) => field.trim());
    if (!uuid?.startsWith('GPU-')) continue;
    devices.set(uuid, {
      index: toNumber(index),
      utilization: toNumber(utilization),
      memoryUsedMiB: toNumber(memoryUsed),
      memoryTotalMiB: toNumber(memoryTotal),
    });
  }
  return devices;
}

const round = (value: number) => parseFloat(value.toFixed(2));
const percent = (used: number, total: number) =>
  round(total > 0 ? (used / total) * 100 : 0);

/**
 * The reading of every device in whole, which is what a job's GPU container
 * is reported: exact on a device the container has to itself, an overestimate
 * on a shared one. The container's own share (its GPU processes, mapped to it
 * through the host pid namespace) is not attributed: that needs `--pid=host`,
 * which a rootless or user-namespaced runtime cannot grant the sidecar.
 */
export function gpuStats(devices: Map<string, GpuDevice>): GpuStat {
  const sorted = [...devices.values()].sort((a, b) => a.index - b.index);
  const usedMiB = sorted.reduce((sum, d) => sum + d.memoryUsedMiB, 0);
  const totalMiB = sorted.reduce((sum, d) => sum + d.memoryTotalMiB, 0);

  // Memory mirrors the container stat: usage in MiB, limit in GiB.
  const perDevice = sorted.map((device) => ({
    index: device.index,
    gpu_percent: round(Math.min(100, device.utilization)),
    memory_usage: round(device.memoryUsedMiB),
    memory_limit: round(device.memoryTotalMiB / 1024),
    memory_percent: percent(device.memoryUsedMiB, device.memoryTotalMiB),
  }));

  return {
    gpu_percent: round(perDevice.reduce((sum, d) => sum + d.gpu_percent, 0)),
    memory_usage: round(usedMiB),
    memory_limit: round(totalMiB / 1024),
    memory_percent: percent(usedMiB, totalMiB),
    devices: perDevice,
  };
}
