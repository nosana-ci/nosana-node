import fs from 'fs';
import path from 'path';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import { createVmImageResolver, QemuHypervisor } from '@nosana/vm-orchestrator';

import { configs } from '../../configs/configs.js';
import { getKit, nodeAddress } from '../../sdk/index.js';
import { pkg } from '../../../static/index.js';
import { readVmHostConfig, type VmNodeOptions } from '../../provider/vmHostConfig.js';
import type { NodeRepository } from '../../repository/NodeRepository.js';
import type { ResourceManager } from '../resource/resourceManager.js';
import { ContainerJobRuntime } from './ContainerJobRuntime.js';
import type { JobRuntimeEnvironment } from './JobRuntimeEnvironment.js';
import { VmJobRuntime } from './VmJobRuntime.js';

/** The operator's choice (`--vm`) and the VMs' limits (`--cores`, `--ram`, `--disk`, `--gpu`, `--gpu-power-limit`). */
export interface JobRuntimeEnvironmentOptions extends VmNodeOptions {
  vm?: boolean;
}

/** What a `--vm` node checks of its host; injectable for tests. */
export interface VmHostSystem {
  platform: NodeJS.Platform;
  exists: (file: string) => boolean;
  /** Whether an executable of that name is on PATH. */
  onPath: (binary: string) => boolean;
  readVmHostConfig: typeof readVmHostConfig;
}

export interface JobRuntimeEnvironmentDeps {
  containerOrchestration: ContainerOrchestrationInterface;
  repository: NodeRepository;
  resourceManager: ResourceManager;
  system?: Partial<VmHostSystem>;
}

/** What QemuHypervisor and the image cache run (their defaults). */
const VM_TOOLS = ['qemu-system-x86_64', 'qemu-img', 'socat', 'genisoimage'];

function onPath(binary: string): boolean {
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

/**
 * Where this node runs its jobs' runtimes: a sidecar container beside the
 * node by default, a golden VM per job with `--vm`. Both composition roots
 * (the node, `nosana node run`) choose here. A `--vm` host that cannot boot
 * a VM is refused now, with what it lacks, rather than at its first job.
 */
export function createJobRuntimeEnvironment(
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
    onPath,
    readVmHostConfig,
    ...deps.system,
  };

  if (system.platform !== 'linux') {
    throw new Error(`--vm needs a Linux host with KVM; this one is ${system.platform}`);
  }
  if (!system.exists('/dev/kvm')) {
    throw new Error(
      '--vm needs KVM: /dev/kvm is missing (enable virtualization in the BIOS and load kvm_intel or kvm_amd)',
    );
  }
  const { vm, jobRuntime, frp, network } = configs();
  if (!vm.image) {
    throw new Error('--vm needs GOLDEN_VM_IMAGE in .env: the golden image each job’s VM boots');
  }

  const host = system.readVmHostConfig(options);
  // QEMU is started under numactl when a VM is pinned to a NUMA node: by
  // VM_NUMA_NODE, or by its GPU's node.
  const pins = host.numaNode !== undefined || Object.keys(host.vfioGpuNuma).length > 0;
  const missing = [...VM_TOOLS, ...(pins ? ['numactl'] : [])].filter(
    (tool) => !system.onPath(tool),
  );
  if (missing.length > 0) {
    throw new Error(`--vm needs ${missing.join(', ')} on PATH`);
  }

  const cacheDir = path.join(host.workRoot, 'nosana-vm-images');
  const hypervisor = new QemuHypervisor({
    workRoot: host.workRoot,
    vfioGpus: host.vfioGpus,
    uefiBios: host.uefiBios,
    diskReserveMiB: host.diskReserveMiB,
    diskCapacityMiB: host.diskCapacityMiB,
    gpuNumaByBdf: host.vfioGpuNuma,
    numaNode: host.numaNode,
  });
  const rpc = getKit().config.solana.rpcEndpoint;

  return new VmJobRuntime(hypervisor, repository, {
    image: vm.image,
    resolveImage: createVmImageResolver({ cacheDir }),
    cacheDir,
    workRoot: host.workRoot,
    capacity: host.resources,
    gpu: host.vfioGpus.length > 0,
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
  });
}
