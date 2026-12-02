import type { VmSpec } from '../VmSpec.js';
import { deviceProblems, sevDeviceProblems } from './deviceProblems.js';
import { gpuProblems } from './gpuProblems.js';
import { memlockProblems } from './memlockProblems.js';
import { defaultVmHostAccess, type VmHostAccess } from './VmHostAccess.js';
import { workRootProblems } from './workRootProblems.js';

/**
 * What stops the node's user from booting VMs of `spec` under `workRoot`, one line each; none
 * when it can. Root may do anything here but find a device missing; a user needs the devices
 * QEMU opens (the SEV device too for a confidential VM), GPUs already on vfio-pci (binding them
 * needs root), a locked-memory limit that holds the guest's RAM, and to own what an earlier run
 * left in the work root.
 */
export function findVmHostAccessProblems(
  spec: VmSpec,
  workRoot: string,
  host: VmHostAccess = defaultVmHostAccess(),
): string[] {
  const gpuVmProblems =
    spec.gpus.length > 0
      ? [...gpuProblems(spec.gpus, host), ...memlockProblems(spec.memoryMiB, host)]
      : [];
  const confidentialVmProblems = spec.confidential ? sevDeviceProblems(host) : [];
  return [
    ...deviceProblems(host),
    ...confidentialVmProblems,
    ...gpuVmProblems,
    ...workRootProblems(workRoot, host),
  ];
}
