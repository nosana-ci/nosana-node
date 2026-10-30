/**
 * The `VM_*` environment variables a `--vm` node reads: each one the fallback for its CLI
 * flag, where it has one, over host auto-detection. Sizes (`32G`) stay strings, parsed only
 * where they are used, so one a CLI flag overrides is never parsed.
 */
export interface VmHostEnv {
  /** `VM_VFIO_GPUS`: passthrough BDFs over the `--gpu` selection; empty disables passthrough. */
  vfioGpus?: string[];
  /** `VM_WORK_ROOT`: where VM work dirs and the image cache live. */
  workRoot?: string;
  /** `VM_NODE_CPUS`: the node's vCPU budget. */
  nodeCpus?: number;
  /** `VM_NODE_MEMORY`: the node's memory budget, a size. */
  nodeMemory?: string;
  /** `VM_NODE_DISK`: the node's disk budget, a size. */
  nodeDisk?: string;
  /** `VM_HOST_RESERVE_CPUS`: logical CPUs kept for the host when the budget is detected. */
  hostReserveCpus?: number;
  /** `VM_HOST_RESERVE_MEMORY`: memory kept for the host when the budget is detected, a size. */
  hostReserveMemory?: string;
  /** `VM_HOST_RESERVE_DISK`: disk kept free when an unsized disk is sized, a size. */
  hostReserveDisk?: string;
  /** `VM_NUMA_NODE`: the NUMA node every VM is pinned to. */
  numaNode?: number;
  /** `VM_GPU_POWER_LIMIT`: power cap in watts for each passthrough GPU. */
  gpuPowerLimitWatts?: number;
}

/**
 * Reads the `VM_*` variables from `env`: the one place a `--vm` node reads them. A count
 * that is not a valid integer reads as unset.
 */
export function readVmHostEnv(env: NodeJS.ProcessEnv = process.env): VmHostEnv {
  return {
    vfioGpus: env.VM_VFIO_GPUS === undefined ? undefined : parseList(env.VM_VFIO_GPUS),
    workRoot: env.VM_WORK_ROOT || undefined,
    nodeCpus: parsePositiveInt(env.VM_NODE_CPUS),
    nodeMemory: env.VM_NODE_MEMORY,
    nodeDisk: env.VM_NODE_DISK,
    hostReserveCpus: parseNonNegativeInt(env.VM_HOST_RESERVE_CPUS),
    hostReserveMemory: env.VM_HOST_RESERVE_MEMORY,
    hostReserveDisk: env.VM_HOST_RESERVE_DISK,
    numaNode: parseNonNegativeInt(env.VM_NUMA_NODE),
    gpuPowerLimitWatts: parsePositiveInt(env.VM_GPU_POWER_LIMIT),
  };
}

/** The non-empty items of a comma-separated list, trimmed. */
function parseList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** An integer of at least 1, or undefined when absent or invalid. */
function parsePositiveInt(value: string | undefined): number | undefined {
  const n = parseNonNegativeInt(value);
  return n !== undefined && n >= 1 ? n : undefined;
}

/** An integer of at least 0, or undefined when absent or invalid. */
function parseNonNegativeInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}
