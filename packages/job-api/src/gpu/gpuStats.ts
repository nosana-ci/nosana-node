import type { TaskStat } from '../types.js';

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
  memoryUsedMiB: number;
  /** Per-process SM utilisation from `nvidia-smi pmon`, when the driver reports it. */
  smPercent?: number;
};

/** One host-wide reading: every GPU, every GPU process and the host process tree. */
export type GpuSnapshot = {
  /** Keyed by GPU uuid. */
  devices: Map<string, GpuDevice>;
  processes: GpuProcess[];
  /** pid -> parent pid for every process on the host. */
  parents: Map<number, number>;
};

const SECTION_SEPARATOR = '---';

/**
 * Runs in the stats sidecar, which shares the host pid namespace. NVML reports
 * host pids, so `ps` from the same namespace is what lets a GPU process be
 * walked up to the container it belongs to; the tree is only listed when
 * there is a GPU process to place. `pmon` is best effort: it is not supported
 * on every device and its errors are dropped.
 */
export const GPU_SAMPLE_SCRIPT = [
  'nvidia-smi --query-gpu=index,uuid,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null',
  `echo ${SECTION_SEPARATOR}`,
  'apps=$(nvidia-smi --query-compute-apps=pid,gpu_uuid,used_memory --format=csv,noheader,nounits 2>/dev/null)',
  'echo "$apps"',
  `echo ${SECTION_SEPARATOR}`,
  'nvidia-smi pmon -c 1 -s u 2>/dev/null',
  `echo ${SECTION_SEPARATOR}`,
  '[ -n "$apps" ] && ps -eo pid=,ppid=',
].join('; ');

const isInt = (value?: string) => /^\d+$/.test(value ?? '');

function toNumber(value: string | undefined): number {
  const parsed = Number(value?.trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function csvFields(line: string): string[] {
  return line.split(',').map((field) => field.trim());
}

export function parseGpuSample(output: string): GpuSnapshot | undefined {
  const sections = output
    .split(new RegExp(`^${SECTION_SEPARATOR}\\r?$`, 'm'))
    .map((section) => section.split(/\r?\n/).filter((line) => line.trim()));
  if (sections.length !== 4) return undefined;
  const [deviceLines, processLines, pmonLines, psLines] = sections;

  const devices = new Map<string, GpuDevice>();
  for (const line of deviceLines) {
    const [index, uuid, utilization, memoryUsed, memoryTotal] = csvFields(line);
    if (!uuid?.startsWith('GPU-')) continue;
    devices.set(uuid, {
      index: toNumber(index),
      utilization: toNumber(utilization),
      memoryUsedMiB: toNumber(memoryUsed),
      memoryTotalMiB: toNumber(memoryTotal),
    });
  }

  // `pmon -s u` prints `# gpu pid type sm mem ...`; an idle GPU shows a row
  // with `-` for the pid and an unsupported counter shows `-` for the value.
  const smByPid = new Map<number, number>();
  for (const line of pmonLines) {
    if (line.trimStart().startsWith('#')) continue;
    const [, pid, , sm] = line.trim().split(/\s+/);
    if (!isInt(pid) || !isInt(sm)) continue;
    smByPid.set(Number(pid), (smByPid.get(Number(pid)) ?? 0) + Number(sm));
  }

  const processes: GpuProcess[] = [];
  for (const line of processLines) {
    const [pid, gpuUuid, memoryUsed] = csvFields(line);
    if (!isInt(pid)) continue;
    processes.push({
      pid: Number(pid),
      gpuUuid,
      memoryUsedMiB: toNumber(memoryUsed),
      smPercent: smByPid.get(Number(pid)),
    });
  }

  const parents = new Map<number, number>();
  for (const line of psLines) {
    const [pid, ppid] = line.trim().split(/\s+/);
    if (isInt(pid) && isInt(ppid)) parents.set(Number(pid), Number(ppid));
  }

  return { devices, processes, parents };
}

const MAX_ANCESTRY_DEPTH = 256;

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
 * the sum of the container's per-process SM figures on a device; when the
 * driver reports none for that device the whole-device figure stands in.
 */
export function attributeGpuStats(
  snapshot: GpuSnapshot,
  rootPid: number,
): GpuStat {
  const perDevice = new Map<
    string,
    { device: GpuDevice; memoryUsedMiB: number; smPercent?: number }
  >();

  for (const process of snapshot.processes) {
    const device = snapshot.devices.get(process.gpuUuid);
    if (!device) continue;
    if (!isDescendantOf(snapshot.parents, process.pid, rootPid)) continue;

    const share = perDevice.get(process.gpuUuid) ?? {
      device,
      memoryUsedMiB: 0,
    };
    share.memoryUsedMiB += process.memoryUsedMiB;
    if (process.smPercent !== undefined) {
      share.smPercent = (share.smPercent ?? 0) + process.smPercent;
    }
    perDevice.set(process.gpuUuid, share);
  }

  const shares = [...perDevice.values()].sort(
    (a, b) => a.device.index - b.device.index,
  );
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
