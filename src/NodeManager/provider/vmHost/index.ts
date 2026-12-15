/** How a `--vm` node runs its VMs on this host: read once at start. */
export { readVmSpec } from './readVmSpec.js';
export type { VmNodeOptions } from './VmNodeOptions.js';
export { hasPciAddress, resolveGpuSelection } from './gpus.js';
export { makeVmWorkRoot } from './workRoot.js';
export {
  AGENT_META_KEYS,
  QEMU_VERSION_NONE,
  readVmHostCapabilities,
  vmHostCapabilitiesToAgentMeta,
} from './hostCapabilities.js';
export type {
  ContainerRuntimeName,
  NodeRuntimeMode,
  VmHostCapabilities,
  VmHostProbeSystem,
} from './hostCapabilities.js';
