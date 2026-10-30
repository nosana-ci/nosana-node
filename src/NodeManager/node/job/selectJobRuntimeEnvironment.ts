import fs from 'fs';
import path from 'path';

import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import {
  createVmImageResolver,
  NUMA_TOOL,
  QemuHypervisor,
  VM_HOST_TOOLS,
  VM_IMAGE_CACHE_DIR,
} from '@nosana/vm-orchestrator';

import { configs, type configType } from '../../configs/configs.js';
import {
  readVmHostConfig,
  type VmHostConfig,
  type VmNodeOptions,
} from '../../provider/vmHost/index.js';
import type { NodeRepository } from '../../repository/NodeRepository.js';
import { getKit, nodeAddress } from '../../sdk/index.js';
import { pkg } from '../../../static/index.js';
import type { ResourceManager } from '../resource/resourceManager.js';
import { ContainerJobRuntime } from './ContainerJobRuntime.js';
import type { JobRuntimeEnvironment } from './JobRuntimeEnvironment.js';
import { VmJobRuntime } from './VmJobRuntime.js';

/** The operator's choice of environment, and the VMs' limits. */
export interface JobRuntimeEnvironmentOptions extends VmNodeOptions {
  /** Run each job's runtime in a VM (`--vm`), not a container beside the node. */
  vm?: boolean;
}

/** What a `--vm` node checks of its host; injectable for tests. */
export interface VmHostSystem {
  /** The host's platform. */
  platform: NodeJS.Platform;
  /** Whether a file exists. */
  exists: (file: string) => boolean;
  /** Whether an executable of that name is on PATH. */
  isOnPath: (binary: string) => boolean;
  /** Reads how the node runs its VMs on this host. */
  readVmHostConfig: typeof readVmHostConfig;
}

/** What either environment runs its jobs' runtimes with. */
export interface JobRuntimeEnvironmentDeps {
  /** The node's container runtime. */
  containerOrchestration: ContainerOrchestrationInterface;
  /** The node's records. */
  repository: NodeRepository;
  /** The node's image and resource cache. */
  resourceManager: ResourceManager;
  /** Overrides of what a `--vm` node checks of its host. */
  system?: Partial<VmHostSystem>;
}

/**
 * Where this node runs its jobs' runtimes: a sidecar container beside the node by default, a
 * golden VM per job with `--vm`. Both composition roots (the node, `nosana node run`) choose
 * here. A `--vm` host that cannot boot a VM is refused now, with what it lacks, rather than at
 * its first job.
 */
export function selectJobRuntimeEnvironment(
  options: JobRuntimeEnvironmentOptions,
  deps: JobRuntimeEnvironmentDeps,
): JobRuntimeEnvironment {
  const { containerOrchestration, repository, resourceManager } = deps;
  if (!options.vm) {
    return new ContainerJobRuntime(containerOrchestration, repository, resourceManager);
  }

  const system: VmHostSystem = {
    platform: process.platform,
    exists: fs.existsSync,
    isOnPath,
    readVmHostConfig,
    ...deps.system,
  };
  assertCanRunKvm(system);
  const settings = configs();
  if (!settings.vm.image) {
    throw new Error('--vm needs GOLDEN_VM_IMAGE in .env: the golden image each job’s VM boots');
  }
  const host = system.readVmHostConfig(options);
  assertVmToolsOnPath(host, system);
  return createVmJobRuntime(host, settings, deps);
}

function isOnPath(binary: string): boolean {
  return (process.env.PATH ?? '').split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, binary), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function assertCanRunKvm({ platform, exists }: VmHostSystem): void {
  if (platform !== 'linux') {
    throw new Error(`--vm needs a Linux host with KVM; this one is ${platform}`);
  }
  if (!exists('/dev/kvm')) {
    throw new Error(
      '--vm needs KVM: /dev/kvm is missing (enable virtualization in the BIOS and load kvm_intel or kvm_amd)',
    );
  }
}

/** QEMU's tools, and numactl when a VM is pinned to a NUMA node (by VM_NUMA_NODE or its GPU's). */
function assertVmToolsOnPath(host: VmHostConfig, system: VmHostSystem): void {
  const isPinned = host.numaNode !== undefined || Object.keys(host.vfioGpuNuma).length > 0;
  const tools = [...VM_HOST_TOOLS, ...(isPinned ? [NUMA_TOOL] : [])];
  const missing = tools.filter((tool) => !system.isOnPath(tool));
  if (missing.length > 0) {
    throw new Error(`--vm needs ${missing.join(', ')} on PATH`);
  }
}

function createVmJobRuntime(
  host: VmHostConfig,
  settings: configType,
  { repository, resourceManager }: JobRuntimeEnvironmentDeps,
): VmJobRuntime {
  const { vm, jobRuntime, frp, network } = settings;
  const cacheDir = path.join(host.workRoot, VM_IMAGE_CACHE_DIR);
  const hypervisor = createHypervisor(host);
  const rpc = getKit().config.solana.rpcEndpoint;

  return new VmJobRuntime(
    {
      image: vm.image,
      cacheDir,
      workRoot: host.workRoot,
      capacity: host.resources,
      gpuPowerLimitWatts: host.gpuPowerLimitWatts,
      runtimeImage: jobRuntime.containerImage,
      nodeAddress: nodeAddress(),
      network,
      ...(rpc ? { rpc } : {}),
      frp: {
        serverAddr: frp.serverAddr,
        serverPort: frp.serverPort,
        containerImage: frp.containerImage,
      },
      resourceManagerImage: resourceManager.volumes.resourceManagerImage,
      nodeVersion: pkg.version,
    },
    { hypervisor, repository, resolveImage: createVmImageResolver({ cacheDir }) },
  );
}

function createHypervisor(host: VmHostConfig): QemuHypervisor {
  return new QemuHypervisor({
    workRoot: host.workRoot,
    vfioGpus: host.vfioGpus,
    uefiBios: host.uefiBios,
    diskReserveMiB: host.diskReserveMiB,
    diskCapacityMiB: host.diskCapacityMiB,
    gpuNumaByBdf: host.vfioGpuNuma,
    numaNode: host.numaNode,
  });
}
