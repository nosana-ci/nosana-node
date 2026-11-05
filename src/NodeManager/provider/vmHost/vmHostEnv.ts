/**
 * The `VM_*` environment variables a `--vm` node reads: the fallbacks for `--cores` and
 * `--ram`, and what the host keeps when they are detected. Sizes (`32G`) stay strings, parsed only
 * where they are used, so one a CLI flag overrides is never parsed.
 */
export interface VmHostEnv {
  /** `VM_NODE_CPUS`: the node's vCPU budget. */
  nodeCpus?: number;
  /** `VM_NODE_MEMORY`: the node's memory budget, a size. */
  nodeMemory?: string;
  /** `VM_HOST_RESERVE_CPUS`: logical CPUs kept for the host when the budget is detected. */
  hostReserveCpus?: number;
  /** `VM_HOST_RESERVE_MEMORY`: memory kept for the host when the budget is detected, a size. */
  hostReserveMemory?: string;
}

/**
 * Reads the `VM_*` variables from `env`: the one place a `--vm` node reads them. A count
 * that is not a valid integer reads as unset.
 */
export function readVmHostEnv(env: NodeJS.ProcessEnv = process.env): VmHostEnv {
  return {
    nodeCpus: parsePositiveInt(env.VM_NODE_CPUS),
    nodeMemory: env.VM_NODE_MEMORY,
    hostReserveCpus: parseNonNegativeInt(env.VM_HOST_RESERVE_CPUS),
    hostReserveMemory: env.VM_HOST_RESERVE_MEMORY,
  };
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
