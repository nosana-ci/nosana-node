import fs from 'fs';
import path from 'path';

import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import {
  createVmImageResolver,
  discoverUefiBios,
  findVmHostAccessProblems,
  hostHasSevSnp,
  KVM_DEVICE,
  QemuHypervisor,
  qemuSupportsIommufd,
  qemuSupportsSevSnp,
  requiredHostTools,
  VM_IMAGE_CACHE_DIR,
  type VmSpec,
} from '@nosana/vm-orchestrator';

import { configs, type configType } from '../../configs/configs.js';
import {
  hasPciAddress,
  makeVmWorkRoot,
  readVmHostCapabilities,
  readVmSpec,
  vmHostCapabilitiesToAgentMeta,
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
  /** Boot those VMs as confidential (AMD SEV-SNP) guests (`--cvm`, which sets `vm` too). */
  cvm?: boolean;
  /** Power cap in watts the guest applies to each GPU (`--gpu-power-limit`). */
  gpuPowerLimit?: number;
}

/** What a `--vm` node checks of its host; injectable for tests. */
export interface VmHostSystem {
  /** The host's platform. */
  platform: NodeJS.Platform;
  /** Whether a file exists. */
  exists: (file: string) => boolean;
  /** Whether an executable of that name is on PATH. */
  isOnPath: (binary: string) => boolean;
  /** Whether the host's QEMU can pass GPUs through (its iommufd backend, QEMU 9.0 or newer). */
  canPassGpus: () => boolean;
  /** Whether the host kernel runs AMD SEV-SNP. */
  hasSevSnp: () => boolean;
  /** Whether the host's QEMU boots SEV-SNP guests with GPUs (QEMU 10.1 or newer). */
  canBootSevSnp: () => boolean;
  /** Reads a host file as UTF-8 text (e.g. `/proc/cpuinfo`, `/proc/sys/kernel/osrelease`). */
  readText: (file: string) => string;
  /** Lists a host directory's entries (e.g. `/sys/kernel/iommu_groups`). */
  readDir: (dir: string) => string[];
  /** The OVMF firmware a confidential VM boots; undefined when the host has none. */
  findUefiFirmware: () => string | undefined;
  /** Reads the VM every job boots from the node's limits and the host. */
  readVmSpec: typeof readVmSpec;
  /** What stops the node's user from booting the VMs under the work root; none when it can. */
  findAccessProblems: (spec: VmSpec, workRoot: string) => string[];
  /** Makes the VMs' work root under the node's data directory, refused on a tmpfs. */
  makeVmWorkRoot: (dataDir: string) => string;
}

/** What either environment runs its jobs' runtimes with. */
export interface JobRuntimeEnvironmentDeps {
  /** The node's container runtime. */
  containerOrchestration: ContainerOrchestrationInterface;
  /** The node's records. */
  repository: NodeRepository;
  /** The node's image and resource cache. */
  resourceManager: ResourceManager;
  /** The node's data directory (`--config`); a `--vm` node's VMs live under it. */
  dataDir: string;
  /** Overrides of what a `--vm` node checks of its host. */
  system?: Partial<VmHostSystem>;
}

/**
 * Where this node runs its jobs' runtimes: a sidecar container beside the node by default, a
 * golden VM per job with `--vm`, a confidential one with `--cvm`. Both composition roots (the
 * node, `nosana node run`) choose here. A host that cannot boot those VMs is refused now, with
 * what it lacks, rather than at its first job.
 */
export function selectJobRuntimeEnvironment(
  options: JobRuntimeEnvironmentOptions,
  deps: JobRuntimeEnvironmentDeps,
): JobRuntimeEnvironment {
  const { containerOrchestration, resourceManager } = deps;
  const containerRuntime = containerOrchestration.name === 'podman' ? 'podman' : 'docker';
  const agentMeta = vmHostCapabilitiesToAgentMeta(
    readVmHostCapabilities(
      { vm: options.vm, cvm: options.cvm, containerRuntime },
      {
        exists: deps.system?.exists ?? fs.existsSync,
        readText: deps.system?.readText ?? ((file) => fs.readFileSync(file, 'utf8')),
        readDir: deps.system?.readDir ?? ((dir) => fs.readdirSync(dir)),
      },
    ),
  );
  if (!options.vm) {
    // The container runtime selects GPUs by index.
    if (hasPciAddress(options.gpu)) throw new Error('PCI addresses in --gpu need --vm');
    return Object.assign(new ContainerJobRuntime(containerOrchestration, resourceManager), {
      agentMeta,
    });
  }

  const system: VmHostSystem = {
    platform: process.platform,
    exists: fs.existsSync,
    readText: (file) => fs.readFileSync(file, 'utf8'),
    readDir: (dir) => fs.readdirSync(dir),
    isOnPath,
    canPassGpus: qemuSupportsIommufd,
    hasSevSnp: () => hostHasSevSnp(),
    canBootSevSnp: () => qemuSupportsSevSnp(),
    findUefiFirmware: () => discoverUefiBios(),
    readVmSpec,
    findAccessProblems: findVmHostAccessProblems,
    makeVmWorkRoot,
    ...deps.system,
  };
  assertCanRunKvm(system);
  const settings = configs();
  if (!settings.vm.image) {
    throw new Error('--vm needs GOLDEN_VM_IMAGE in .env: the golden image each job’s VM boots');
  }
  const nodeSpec = system.readVmSpec(options);
  const spec: VmSpec = options.cvm ? { ...nodeSpec, confidential: true } : nodeSpec;
  assertVmToolsOnPath(spec, system);
  assertQemuCanPassGpus(spec, system);
  assertCanLaunchConfidentialVms(spec, system);
  const workRoot = system.makeVmWorkRoot(deps.dataDir);
  assertCanBootVms(spec, workRoot, system);
  const host = { spec, workRoot, gpuPowerLimitWatts: options.gpuPowerLimit };
  return Object.assign(createVmJobRuntime(host, settings, deps), { agentMeta });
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
  if (!exists(KVM_DEVICE)) {
    throw new Error(
      `--vm needs KVM: ${KVM_DEVICE} is missing (enable virtualization in the BIOS and load kvm_intel or kvm_amd)`,
    );
  }
}

/** The host binaries a VM of `spec` needs (see requiredHostTools). */
function assertVmToolsOnPath(spec: VmSpec, system: VmHostSystem): void {
  const missing = requiredHostTools(spec).filter((tool) => !system.isOnPath(tool));
  if (missing.length > 0) {
    throw new Error(`--vm needs ${missing.join(', ')} on PATH`);
  }
}

/** A GPU VM needs a QEMU with the iommufd backend its passthrough uses. */
function assertQemuCanPassGpus(spec: VmSpec, system: VmHostSystem): void {
  if (spec.gpus.length === 0 || system.canPassGpus()) return;
  throw new Error(
    '--vm needs QEMU 9.0 or newer to pass GPUs through (its iommufd backend); this host’s ' +
      'qemu-system-x86_64 has no iommufd: upgrade QEMU',
  );
}

/**
 * A confidential VM needs a host kernel running SEV-SNP, the OVMF firmware that launches it, and
 * a QEMU that boots it with GPUs passed through. Every gap is named at once.
 */
function assertCanLaunchConfidentialVms(spec: VmSpec, system: VmHostSystem): void {
  if (!spec.confidential) return;
  const problems = [
    ...(system.hasSevSnp()
      ? []
      : ['AMD SEV-SNP in the host kernel: enable it in the BIOS and in kvm_amd (sev_snp=Y)']),
    ...(system.findUefiFirmware() ? [] : ['OVMF firmware: install the ovmf package']),
    ...(system.canBootSevSnp() ? [] : ['QEMU 10.1 or newer: upgrade qemu-system-x86_64']),
  ];
  if (problems.length === 0) return;
  throw new Error(
    '--cvm cannot launch confidential VMs on this host; it needs:\n' +
      problems.map((problem) => `  - ${problem}`).join('\n'),
  );
}

/**
 * The node's user must be able to boot the VMs: open QEMU's devices, use GPUs already on
 * vfio-pci, lock the guest's RAM, and write the work root. Every gap is named at once.
 */
function assertCanBootVms(spec: VmSpec, workRoot: string, system: VmHostSystem): void {
  const problems = system.findAccessProblems(spec, workRoot);
  if (problems.length === 0) return;
  throw new Error(
    '--vm cannot boot VMs as this user: prepare the host for it with `sudo nosana-node ' +
      'vm-setup --gpu <gpus>`, run the node as root, or fix:\n' +
      problems.map((problem) => `  - ${problem}`).join('\n'),
  );
}

/** What a `--vm` node runs its VMs with, read once at start. */
interface VmNodeHost {
  /** The VM every job boots. */
  spec: VmSpec;
  /** Where the VMs' work dirs and the image cache live. */
  workRoot: string;
  /** Power cap in watts the guest applies to each GPU. */
  gpuPowerLimitWatts?: number;
}

function createVmJobRuntime(
  { spec, workRoot, gpuPowerLimitWatts }: VmNodeHost,
  settings: configType,
  { repository, resourceManager }: JobRuntimeEnvironmentDeps,
): VmJobRuntime {
  const { vm, jobRuntime, frp, network } = settings;
  const cacheDir = path.join(workRoot, VM_IMAGE_CACHE_DIR);
  const hypervisor = new QemuHypervisor({ workRoot });
  const rpc = getKit().config.solana.rpcEndpoint;

  return new VmJobRuntime(
    {
      image: vm.image,
      cacheDir,
      workRoot,
      spec,
      gpuPowerLimitWatts,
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
      getMinDiskSpaceGb: () => resourceManager.minDiskSpaceGb,
    },
    { hypervisor, repository, resolveImage: createVmImageResolver({ cacheDir }) },
  );
}
