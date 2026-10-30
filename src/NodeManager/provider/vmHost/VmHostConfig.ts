import type { VmSpec } from '@nosana/vm-orchestrator';

/**
 * How a `--vm` node runs its VMs on this host: the GPUs it passes through, where the
 * VMs live, its resource budget and NUMA pinning (see readVmHostConfig).
 */
export interface VmHostConfig {
  /** GPUs available for VFIO passthrough, as host PCI addresses (BDFs). */
  vfioGpus: string[];
  /** OVMF firmware a GPU VM boots (see discoverUefiBios); undefined when the host has none. */
  uefiBios?: string;
  /** Where VM work dirs and the image cache live; never a tmpfs (see assertNotTmpfs). */
  workRoot: string;
  /** The node's vCPU/memory budget: the default for an unsized job, the ceiling for a sized one. */
  resources: VmSpec;
  /**
   * MiB kept free on the work filesystem when sizing an unsized disk without a disk budget;
   * undefined: the hypervisor's default, max(10 GiB, 10% of the filesystem).
   */
  diskReserveMiB?: number;
  /**
   * The node's disk budget in MiB: the default and the ceiling for a job's disk, so several
   * nodes can split one disk. Undefined: an unsized disk grows to fill the work filesystem.
   */
  diskCapacityMiB?: number;
  /**
   * NUMA node of each passthrough GPU (BDF to node), so a GPU VM is pinned to its GPU's
   * socket; a GPU without an entry (single-node host, `numa_node` -1) is not pinned.
   */
  vfioGpuNuma: Record<string, number>;
  /** NUMA node every VM is pinned to, over its GPU's; for partitioning a host by hand. */
  numaNode?: number;
  /** Power cap in watts for each passthrough GPU; the guest applies it, the host cannot. */
  gpuPowerLimitWatts?: number;
}

/**
 * Per-node limits from the CLI (`nosana node start --cores 6 --ram 32 --disk 800 --gpu 0`).
 * A missing flag falls back to its `VM_*` variable, then to host auto-detection.
 */
export interface VmNodeOptions {
  /** vCPU budget for this node's VMs (`--cores`). */
  cores?: number;
  /** Memory budget in GiB (`--ram`). */
  ram?: number;
  /** Disk budget in GiB (`--disk`). */
  disk?: number;
  /** GPU selection: NVIDIA indices (`'0,1'`) or `'all'` (`--gpu`). */
  gpu?: string;
  /** Power cap in watts for each GPU this node's VMs use (`--gpu-power-limit`). */
  gpuPowerLimit?: number;
}
