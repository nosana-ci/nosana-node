import os from 'node:os';

import { detectVmCapacity, readDiskBudget } from './capacity.js';
import { discoverUefiBios } from './firmware.js';
import { detectHostGpus, readPciNumaNode, resolveGpuPassthrough, type HostGpu } from './gpus.js';
import type { VmHostConfig, VmNodeOptions } from './VmHostConfig.js';
import { readVmHostEnv, type VmHostEnv } from './vmHostEnv.js';
import { assertNotTmpfs } from './workRoot.js';

/**
 * Reads how this node runs its VMs on this host, from its CLI limits (`options`), the `VM_*`
 * variables and the host itself. Node configuration, not the hypervisor's: both composition
 * roots (the node, `nosana node run`) read it.
 *
 * - GPUs: the `--gpu` selection resolved to vfio-pci BDFs, or `VM_VFIO_GPUS` verbatim; each
 *   one's NUMA node, so a GPU VM is pinned to its GPU's socket (`VM_NUMA_NODE` pins every VM).
 * - Budget: vCPUs, memory and disk (see detectVmCapacity and readDiskBudget), and the GPU
 *   power cap (`--gpu-power-limit`, else `VM_GPU_POWER_LIMIT`).
 * - Host: the OVMF firmware for GPU VMs, and the work root (`VM_WORK_ROOT`, else the OS
 *   tmpdir), refused on a tmpfs.
 */
export function readVmHostConfig(options: VmNodeOptions = {}): VmHostConfig {
  const env = readVmHostEnv();
  const hostGpus = env.vfioGpus === undefined ? detectHostGpus() : [];
  const vfioGpus = env.vfioGpus ?? resolveGpuPassthrough(options.gpu, hostGpus);
  const workRoot = env.workRoot ?? os.tmpdir();
  assertNotTmpfs(workRoot);
  const diskBudget = readDiskBudget(options, env);
  const vfioGpuNuma = mapGpuNumaNodes(vfioGpus, hostGpus);

  return {
    vfioGpus,
    uefiBios: discoverUefiBios(),
    workRoot,
    resources: detectVmCapacity(options, env),
    ...diskBudget,
    vfioGpuNuma,
    numaNode: env.numaNode,
    gpuPowerLimitWatts: resolveGpuPowerLimit(options, env),
  };
}

/**
 * The NUMA node of each passthrough GPU that has one: as detected, or read from sysfs for a
 * BDF `VM_VFIO_GPUS` names.
 */
function mapGpuNumaNodes(vfioGpus: string[], hostGpus: HostGpu[]): Record<string, number> {
  const numaByBdf: Record<string, number> = {};
  for (const bdf of vfioGpus) {
    const detected = hostGpus.find((gpu) => gpu.bdf === bdf);
    const node = detected ? detected.numaNode : readPciNumaNode(bdf);
    if (node !== undefined) numaByBdf[bdf] = node;
  }
  return numaByBdf;
}

function resolveGpuPowerLimit(
  { gpuPowerLimit }: VmNodeOptions,
  env: VmHostEnv,
): number | undefined {
  return gpuPowerLimit && gpuPowerLimit > 0 ? gpuPowerLimit : env.gpuPowerLimitWatts;
}
