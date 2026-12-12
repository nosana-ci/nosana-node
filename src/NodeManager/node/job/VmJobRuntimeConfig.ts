import type { sweepVmImageCache, Hypervisor, VmSpec } from '@nosana/vm-orchestrator';

import type { NodeRepository } from '../../repository/NodeRepository.js';
import type { JobRuntimeNodeSettings } from './buildJobRuntimeEnv.js';

/** What every job's VM is booted from and with, and what its sidecar is told. */
export interface VmJobRuntimeConfig extends JobRuntimeNodeSettings {
  /** The golden image every job's VM boots (`GOLDEN_VM_IMAGE`). */
  image: string;
  /** Where the image resolver caches images. */
  cacheDir: string;
  /** Where the VMs' work dirs are (`<data dir>/vms`). */
  workRoot: string;
  /** The VM every job boots: its vCPUs, memory, GPUs and disk. */
  spec: VmSpec;
  /** Power cap (watts) the guest applies to each GPU. */
  gpuPowerLimitWatts?: number;
  /** The `nosana/job-runtime` image the guest pulls and runs (`JOB_RUNTIME_IMAGE`). */
  runtimeImage: string;
  /** How long a powered-down guest gets to stop before QEMU is killed; 20 s by default. */
  shutdownGraceMs?: number;
  /** How often the console is read for what the guest wrote since; 250 ms by default. */
  outputPollMs?: number;
  /** Target free disk space in GiB passed into each guest's seed. */
  getMinDiskSpaceGb?: () => number;
}

/** What the runtime runs its VMs with; injectable for tests. */
export interface VmJobRuntimeSystem {
  /** Boots VMs, and attaches to or releases those a record names. */
  hypervisor: Hypervisor;
  /** Keeps each job's VM record, by which a later node process finds the VM. */
  repository: NodeRepository;
  /** Resolves an image to a local file, downloading and verifying it when missing. */
  resolveImage: (image: string) => Promise<string>;
  /** Deletes the cached images nothing needs any more; sweepVmImageCache by default. */
  sweepImageCache?: typeof sweepVmImageCache;
}
