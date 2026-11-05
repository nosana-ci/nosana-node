import os from 'node:os';

import { parseMemoryToMiB, type VmSpec } from '@nosana/vm-orchestrator';

import type { VmNodeOptions } from './VmNodeOptions.js';
import type { VmHostEnv } from './vmHostEnv.js';

/** Logical CPUs kept for the host when the node's budget is detected. */
const DEFAULT_RESERVE_CPUS = 1;
/** The least memory kept for the host when the node's budget is detected. */
const MIN_RESERVE_MEMORY_MIB = 2048;
/** The share of the host's memory kept for it, when more than MIN_RESERVE_MEMORY_MIB. */
const RESERVE_MEMORY_FRACTION = 0.1;
/** The smallest budget detection answers, however much the host keeps. */
const MIN_VCPUS = 1;
const MIN_MEMORY_MIB = 512;
const MIB_PER_GIB = 1024;
const BYTES_PER_MIB = 1024 * 1024;

/** The vCPUs and memory every VM of the node gets. */
export type VmCapacity = Pick<VmSpec, 'vcpus' | 'memoryMiB'>;

/**
 * The node's vCPU/memory budget: what one node may give its VMs, the default for an unsized
 * job and the ceiling for a sized one. Each is the CLI flag (`--cores`, `--ram` in GiB), else
 * its env var (`VM_NODE_CPUS`, `VM_NODE_MEMORY`), used as-is so several nodes can split one
 * host; else the host's total minus what the host keeps (`VM_HOST_RESERVE_CPUS`,
 * `VM_HOST_RESERVE_MEMORY`), floored at 1 vCPU and 512 MiB.
 *
 * Detection reads the host through `os`, so a node in a cgroup-limited container sees the
 * machine's totals rather than its share; such a host pins its budget.
 */
export function detectVmCapacity(options: VmNodeOptions, env: VmHostEnv): VmCapacity {
  return { vcpus: detectVcpus(options, env), memoryMiB: detectMemoryMiB(options, env) };
}

function detectVcpus({ cores }: VmNodeOptions, env: VmHostEnv): number {
  if (cores && cores > 0) return Math.floor(cores);
  if (env.nodeCpus !== undefined) return env.nodeCpus;
  const totalCpus = os.cpus().length || 1;
  return Math.max(MIN_VCPUS, totalCpus - (env.hostReserveCpus ?? DEFAULT_RESERVE_CPUS));
}

function detectMemoryMiB({ ram }: VmNodeOptions, env: VmHostEnv): number {
  if (ram && ram > 0) return Math.floor(ram * MIB_PER_GIB);
  if (env.nodeMemory !== undefined) return parseMemoryToMiB(env.nodeMemory);
  const totalMiB = Math.floor(os.totalmem() / BYTES_PER_MIB);
  return Math.max(MIN_MEMORY_MIB, totalMiB - hostReserveMemoryMiB(totalMiB, env));
}

function hostReserveMemoryMiB(totalMiB: number, env: VmHostEnv): number {
  if (env.hostReserveMemory !== undefined) return parseMemoryToMiB(env.hostReserveMemory);
  return Math.max(MIN_RESERVE_MEMORY_MIB, Math.floor(totalMiB * RESERVE_MEMORY_FRACTION));
}
