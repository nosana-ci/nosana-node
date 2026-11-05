/**
 * Per-node limits from the CLI (`nosana node start --cores 6 --ram 32 --disk 800 --gpu 0`),
 * read into the VmSpec every job's VM boots (see readVmSpec).
 */
export interface VmNodeOptions {
  /** vCPU budget for this node's VMs (`--cores`); else `VM_NODE_CPUS`, else detected. */
  cores?: number;
  /** Memory budget in GiB (`--ram`); else `VM_NODE_MEMORY`, else detected. */
  ram?: number;
  /** Disk size in GiB (`--disk`); else sized from the work root's free space. */
  disk?: number;
  /** GPU selection: NVIDIA indices and PCI addresses (`'0,0000:81:00.0'`) or `'all'` (`--gpu`). */
  gpu?: string;
}
