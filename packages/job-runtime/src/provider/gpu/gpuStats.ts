import type { TaskStat } from '../../taskManager/types.js';

export type GpuStat = NonNullable<TaskStat['gpu']>;

export type GpuDevice = {
  index: number;
  /** Whole-device utilisation, percent. */
  utilization: number;
  memoryUsedMiB: number;
  memoryTotalMiB: number;
};

export type GpuProcess = {
  pid: number;
  gpuUuid: string;
  /** Framebuffer memory from `nvidia-smi pmon`, when the driver reports it. */
  memoryUsedMiB?: number;
  /** Per-process SM utilisation from `nvidia-smi pmon`, when the driver reports it. */
  smPercent?: number;
};

/** One host-wide reading: every GPU, every GPU process and where they sit. */
export type GpuSnapshot = {
  /** Keyed by GPU uuid. */
  devices: Map<string, GpuDevice>;
  processes: GpuProcess[];
  /**
   * pid -> parent pid for every GPU process and its ancestors up to init,
   * and nothing else on the host. A pid missing from here has no known
   * parent, so it is under no container.
   */
  parents: Map<number, number>;
};

/** `nvidia-smi` arguments for the per-device figures, one CSV line per GPU. */
export const GPU_QUERY_ARGS = [
  '--query-gpu=index,uuid,utilization.gpu,memory.used,memory.total',
  '--format=csv,noheader,nounits',
];

/**
 * `nvidia-smi` arguments for the per-process figures: `-s um` is utilisation
 * plus framebuffer memory, one row per (gpu, pid). pmon is best effort: it is
 * not supported on every device and its errors are dropped. Its `fb` column
 * comes from the same NVML accounting as `--query-compute-apps=used_memory`
 * (and is `-` exactly where that prints `[N/A]`, e.g. WSL and some vGPU), so
 * the latter is not run as well.
 */
export const GPU_PMON_ARGS = ['pmon', '-c', '1', '-s', 'um'];

const isInt = (value?: string) => /^\d+$/.test(value ?? '');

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

/**
 * The processes from {@link GPU_PMON_ARGS} output. pmon prints a header naming
 * its columns (`# gpu pid type sm mem enc dec ... fb ... command`), then one
 * row per GPU process. The column set varies with the driver (newer ones add
 * `jpg`, `ofa` and `ccpm`), so the columns are located by name. `-` stands for
 * an unsupported counter, and an idle GPU shows a row with `-` as the pid.
 * The gpu index is mapped to its uuid through `devices`.
 */
export function parseGpuProcesses(
  output: string,
  devices: Map<string, GpuDevice>,
): GpuProcess[] {
  const uuidByIndex = new Map(
    [...devices].map(([uuid, device]) => [device.index, uuid]),
  );
  const processes: GpuProcess[] = [];
  let columns: string[] | undefined;
  for (const line of output.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] === '#') {
      // The names header; the units header (`# Idx # C/G % ...`) is skipped.
      if (fields[1] === 'gpu') columns = fields.slice(1);
      continue;
    }
    if (!columns) continue;
    const names = columns;
    const column = (name: string) => fields[names.indexOf(name)];
    const pid = column('pid');
    const gpu = column('gpu');
    if (!isInt(pid) || !isInt(gpu)) continue;
    const gpuUuid = uuidByIndex.get(Number(gpu));
    if (!gpuUuid) continue;
    const sm = column('sm');
    const fb = column('fb');
    processes.push({
      pid: Number(pid),
      gpuUuid,
      ...(isInt(fb) ? { memoryUsedMiB: Number(fb) } : {}),
      ...(isInt(sm) ? { smPercent: Number(sm) } : {}),
    });
  }
  return processes;
}

export const MAX_ANCESTRY_DEPTH = 256;

/** Whether `pid` is `rootPid` or one of its descendants. */
export function isDescendantOf(
  parents: Map<number, number>,
  pid: number,
  rootPid: number,
): boolean {
  let current: number | undefined = pid;
  for (
    let depth = 0;
    depth < MAX_ANCESTRY_DEPTH && current !== undefined;
    depth++
  ) {
    if (current === rootPid) return true;
    if (current <= 1) return false;
    current = parents.get(current);
  }
  return false;
}

const round = (value: number) => parseFloat(value.toFixed(2));
const percent = (used: number, total: number) =>
  round(total > 0 ? (used / total) * 100 : 0);

/**
 * The share of the snapshot that belongs to the container whose init process
 * is `rootPid`: every GPU process under it, grouped per device. Utilisation is
 * the sum of the container's per-process SM figures on a device, and memory
 * the sum of their framebuffer figures; when the driver reports none for that
 * device the whole-device figure stands in (exact on a device the container
 * has to itself, an overestimate on a shared one, never a false zero).
 *
 * A snapshot with no process at all is read the same way, with every device
 * standing in whole: pmon lists none not only on an idle host but wherever it
 * cannot resolve the pids the driver reports, which are the real host's. A
 * sidecar whose "host" pid namespace is itself a container's (podman inside a
 * docker container started without `--pid=host`) sees none of them, and the
 * job's GPU would otherwise read as a false zero for as long as it runs.
 */
export function attributeGpuStats(
  snapshot: GpuSnapshot,
  rootPid: number,
): GpuStat {
  type Share = { device: GpuDevice; memoryUsedMiB?: number; smPercent?: number };
  const perDevice = new Map<string, Share>();

  for (const process of snapshot.processes) {
    const device = snapshot.devices.get(process.gpuUuid);
    if (!device) continue;
    if (!isDescendantOf(snapshot.parents, process.pid, rootPid)) continue;

    const share = perDevice.get(process.gpuUuid) ?? { device };
    if (process.memoryUsedMiB !== undefined) {
      share.memoryUsedMiB = (share.memoryUsedMiB ?? 0) + process.memoryUsedMiB;
    }
    if (process.smPercent !== undefined) {
      share.smPercent = (share.smPercent ?? 0) + process.smPercent;
    }
    perDevice.set(process.gpuUuid, share);
  }

  const attributed: Share[] =
    snapshot.processes.length === 0
      ? [...snapshot.devices.values()].map((device) => ({ device }))
      : [...perDevice.values()];
  const shares = attributed
    .sort((a, b) => a.device.index - b.device.index)
    .map(({ device, memoryUsedMiB, smPercent }) => ({
      device,
      memoryUsedMiB: memoryUsedMiB ?? device.memoryUsedMiB,
      smPercent,
    }));
  const usedMiB = shares.reduce((sum, s) => sum + s.memoryUsedMiB, 0);
  const totalMiB = shares.reduce((sum, s) => sum + s.device.memoryTotalMiB, 0);

  // Memory mirrors the container stat: usage in MiB, limit in GiB.
  const devices = shares.map(({ device, memoryUsedMiB, smPercent }) => ({
    index: device.index,
    gpu_percent: round(Math.min(100, smPercent ?? device.utilization)),
    memory_usage: round(memoryUsedMiB),
    memory_limit: round(device.memoryTotalMiB / 1024),
    memory_percent: percent(memoryUsedMiB, device.memoryTotalMiB),
  }));

  return {
    gpu_percent: round(devices.reduce((sum, d) => sum + d.gpu_percent, 0)),
    memory_usage: round(usedMiB),
    memory_limit: round(totalMiB / 1024),
    memory_percent: percent(usedMiB, totalMiB),
    devices,
  };
}
