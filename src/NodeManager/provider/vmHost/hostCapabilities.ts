import fs from 'fs';

import { hostHasSevSnp } from '@nosana/vm-orchestrator';

/** Marker files created by Docker and Podman inside a container. */
const CONTAINER_MARKERS = ['/.dockerenv', '/run/.containerenv'] as const;

/** Sysfs module directories present while the host kernel has KVM loaded. */
const KVM_MODULE_DIRS = ['/sys/module/kvm_intel', '/sys/module/kvm_amd'] as const;

/** Host procfs/sysfs paths readable inside standard Docker and Podman containers. */
const CPUINFO_PATH = '/proc/cpuinfo';
const OSRELEASE_PATH = '/proc/sys/kernel/osrelease';
const IOMMU_GROUPS_DIR = '/sys/kernel/iommu_groups';

/** Minimum Linux kernel version required for iommufd GPU passthrough (VFIO cdev). */
const MIN_VM_KERNEL = { major: 6, minor: 6 };

/** Value reported when the kernel release cannot be read. */
export const KERNEL_VERSION_UNKNOWN = 'unknown';

/** Benchmark agent metadata env var keys (`AGENT_META_*`). */
export const AGENT_META_KEYS = {
  inContainer: 'AGENT_META_IN_CONTAINER',
  runtimeMode: 'AGENT_META_RUNTIME_MODE',
  cpuVirt: 'AGENT_META_CPU_VIRT',
  kvmModule: 'AGENT_META_KVM_MODULE',
  iommuEnabled: 'AGENT_META_IOMMU_ENABLED',
  sevSnp: 'AGENT_META_SEV_SNP',
  kernelVersion: 'AGENT_META_KERNEL_VERSION',
  vmReady: 'AGENT_META_VM_READY',
} as const;

export type ContainerRuntimeName = 'docker' | 'podman';

export type NodeRuntimeMode = ContainerRuntimeName | 'vm' | 'cvm';

/** Container-safe host VM readiness and node runtime metadata probed once at startup. */
export interface VmHostCapabilities {
  /** Whether the node process itself is running inside a container. */
  inContainer: boolean;
  /** The job runtime mode this node was started in. */
  runtimeMode: NodeRuntimeMode;
  /** Whether `/proc/cpuinfo` advertises hardware virtualization (`vmx` or `svm`). */
  cpuVirt: boolean;
  /** Whether `kvm_intel` or `kvm_amd` is loaded in `/sys/module/`. */
  kvmModule: boolean;
  /** Whether `/sys/kernel/iommu_groups` contains at least one IOMMU group. */
  iommuEnabled: boolean;
  /** Whether AMD SEV-SNP is enabled in `/sys/module/kvm_amd/parameters/sev_snp`. */
  sevSnp: boolean;
  /** Host Linux kernel release from `/proc/sys/kernel/osrelease`, or undefined when unreadable. */
  kernelVersion: string | undefined;
  /** Whether the host meets the container-observable VM prerequisites (KVM, IOMMU, kernel 6.6+). */
  vmReady: boolean;
}

/** Injectable system reads for {@link readVmHostCapabilities}. */
export interface VmHostProbeSystem {
  exists: (file: string) => boolean;
  readText: (file: string) => string;
  readDir: (dir: string) => string[];
}

/**
 * Probes node configuration and container-safe host VM readiness from `/proc` and `/sys`
 * once at startup. Never throws: unreadable paths are recorded as `false` / `undefined`.
 */
export function readVmHostCapabilities(
  options: { vm?: boolean; cvm?: boolean; containerRuntime: ContainerRuntimeName },
  system?: Partial<VmHostProbeSystem>,
): VmHostCapabilities {
  const probe: VmHostProbeSystem = {
    exists: fs.existsSync,
    readText: (file) => fs.readFileSync(file, 'utf8'),
    readDir: (dir) => fs.readdirSync(dir),
    ...system,
  };
  const runtimeMode: NodeRuntimeMode = options.cvm
    ? 'cvm'
    : options.vm
      ? 'vm'
      : options.containerRuntime;
  const cpuVirt = hasCpuVirtFlag(probe.readText);
  const kvmModule = KVM_MODULE_DIRS.some((dir) => probe.exists(dir));
  const iommuEnabled = hasIommuGroups(probe.readDir);
  const kernelVersion = readKernelVersion(probe.readText);
  const vmReady =
    cpuVirt &&
    kvmModule &&
    iommuEnabled &&
    kernelVersion !== undefined &&
    kernelAtLeast(kernelVersion, MIN_VM_KERNEL.major, MIN_VM_KERNEL.minor);

  return {
    inContainer: CONTAINER_MARKERS.some((marker) => probe.exists(marker)),
    runtimeMode,
    cpuVirt,
    kvmModule,
    iommuEnabled,
    sevSnp: hostHasSevSnp(probe.readText),
    kernelVersion,
    vmReady,
  };
}

/** Formats startup VM host capabilities as `AGENT_META_*` benchmark env vars. */
export function vmHostCapabilitiesToAgentMeta(
  capabilities: VmHostCapabilities,
): Record<string, string> {
  return {
    [AGENT_META_KEYS.inContainer]: String(capabilities.inContainer),
    [AGENT_META_KEYS.runtimeMode]: capabilities.runtimeMode,
    [AGENT_META_KEYS.cpuVirt]: String(capabilities.cpuVirt),
    [AGENT_META_KEYS.kvmModule]: String(capabilities.kvmModule),
    [AGENT_META_KEYS.iommuEnabled]: String(capabilities.iommuEnabled),
    [AGENT_META_KEYS.sevSnp]: String(capabilities.sevSnp),
    [AGENT_META_KEYS.kernelVersion]: capabilities.kernelVersion ?? KERNEL_VERSION_UNKNOWN,
    [AGENT_META_KEYS.vmReady]: String(capabilities.vmReady),
  };
}

/** Whether a Linux kernel release string (e.g. `6.8.0-45-generic`) is at least `major.minor`. */
export function kernelAtLeast(release: string, major: number, minor: number): boolean {
  const match = /^(\d+)\.(\d+)/.exec(release.trim());
  if (!match) return false;
  const [gotMajor, gotMinor] = [Number(match[1]), Number(match[2])];
  return gotMajor > major || (gotMajor === major && gotMinor >= minor);
}

function hasCpuVirtFlag(readText: (file: string) => string): boolean {
  try {
    return /^flags\s*:.*\b(vmx|svm)\b/m.test(readText(CPUINFO_PATH));
  } catch {
    return false;
  }
}

function hasIommuGroups(readDir: (dir: string) => string[]): boolean {
  try {
    return readDir(IOMMU_GROUPS_DIR).length > 0;
  } catch {
    return false;
  }
}

function readKernelVersion(readText: (file: string) => string): string | undefined {
  try {
    const version = readText(OSRELEASE_PATH).trim();
    return version || undefined;
  } catch {
    return undefined;
  }
}
