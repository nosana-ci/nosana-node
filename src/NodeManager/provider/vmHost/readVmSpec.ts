import type { VmSpec } from '@nosana/vm-orchestrator';

import { detectVmCapacity } from './capacity.js';
import { resolveGpuSelection, type DetectHostGpusOptions } from './gpus.js';
import type { VmNodeOptions } from './VmNodeOptions.js';
import { readVmHostEnv } from './vmHostEnv.js';

const MIB_PER_GIB = 1024;

/**
 * The VM every job of a `--vm` node boots, read once at start from its CLI limits
 * (`options`), their `VM_*` fallbacks and the host: the vCPUs and memory (see
 * detectVmCapacity), the `--gpu` selection resolved to vfio-pci BDFs (see
 * resolveGpuSelection), and the `--disk` size. Throws when `--gpu` names a GPU it cannot pass
 * through. `gpuSources` is where the GPUs are looked up; the host's by default.
 */
export function readVmSpec(
  options: VmNodeOptions = {},
  gpuSources: DetectHostGpusOptions = {},
): VmSpec {
  return {
    ...detectVmCapacity(options, readVmHostEnv()),
    gpus: resolveGpuSelection(options.gpu, gpuSources),
    diskMiB: readDiskMiB(options),
  };
}

/** `--disk` in MiB; undefined without it, and the hypervisor sizes the disk from free space. */
function readDiskMiB({ disk }: VmNodeOptions): number | undefined {
  return disk && disk > 0 ? Math.floor(disk * MIB_PER_GIB) : undefined;
}
