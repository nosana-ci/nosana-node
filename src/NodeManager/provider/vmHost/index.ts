/** How a `--vm` node runs its VMs on this host: read once at start. */
export { readVmSpec } from './readVmSpec.js';
export type { VmNodeOptions } from './VmNodeOptions.js';
export { hasPciAddress, resolveGpuSelection } from './gpus.js';
export { makeVmWorkRoot } from './workRoot.js';
