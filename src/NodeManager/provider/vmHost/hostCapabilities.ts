import fs from 'fs';

import { KVM_DEVICE, readQemuVersion } from '@nosana/vm-orchestrator';

/** Marker files created by Docker and Podman inside a container. */
const CONTAINER_MARKERS = ['/.dockerenv', '/run/.containerenv'] as const;

/** Value reported when no QEMU binary is available in the node's environment. */
export const QEMU_VERSION_NONE = 'none';

/** Benchmark agent metadata env var keys (`AGENT_META_*`). */
export const AGENT_META_KEYS = {
  kvmDevice: 'AGENT_META_KVM_DEVICE',
  qemuVersion: 'AGENT_META_QEMU_VERSION',
  inContainer: 'AGENT_META_IN_CONTAINER',
  runtimeMode: 'AGENT_META_RUNTIME_MODE',
} as const;

export type ContainerRuntimeName = 'docker' | 'podman';

export type NodeRuntimeMode = ContainerRuntimeName | 'vm' | 'cvm';

/** Host VM capabilities probed once at node startup for benchmark telemetry. */
export interface VmHostCapabilities {
  /** Whether `/dev/kvm` exists in the node's filesystem view. */
  kvmDevice: boolean;
  /** Version string from `qemu-system-x86_64 --version`, or undefined when absent. */
  qemuVersion: string | undefined;
  /** Whether the node process itself is running inside a container. */
  inContainer: boolean;
  /** The job runtime mode this node was started in. */
  runtimeMode: NodeRuntimeMode;
}

/** Injectable system reads for {@link readVmHostCapabilities}. */
export interface VmHostProbeSystem {
  exists: (file: string) => boolean;
  readQemuVersion: () => string | undefined;
}

/**
 * Probes KVM, QEMU, containerization, and runtime mode once at node startup.
 * Never throws: absent devices or binaries are recorded as `false` / `undefined`.
 */
export function readVmHostCapabilities(
  options: { vm?: boolean; cvm?: boolean; containerRuntime: ContainerRuntimeName },
  system?: Partial<VmHostProbeSystem>,
): VmHostCapabilities {
  const probe: VmHostProbeSystem = {
    exists: fs.existsSync,
    readQemuVersion: () => readQemuVersion(),
    ...system,
  };
  const runtimeMode: NodeRuntimeMode = options.cvm
    ? 'cvm'
    : options.vm
      ? 'vm'
      : options.containerRuntime;
  return {
    kvmDevice: probe.exists(KVM_DEVICE),
    qemuVersion: probe.readQemuVersion(),
    inContainer: CONTAINER_MARKERS.some((marker) => probe.exists(marker)),
    runtimeMode,
  };
}

/** Formats startup VM host capabilities as `AGENT_META_*` benchmark env vars. */
export function vmHostCapabilitiesToAgentMeta(
  capabilities: VmHostCapabilities,
): Record<string, string> {
  return {
    [AGENT_META_KEYS.kvmDevice]: String(capabilities.kvmDevice),
    [AGENT_META_KEYS.qemuVersion]: capabilities.qemuVersion ?? QEMU_VERSION_NONE,
    [AGENT_META_KEYS.inContainer]: String(capabilities.inContainer),
    [AGENT_META_KEYS.runtimeMode]: capabilities.runtimeMode,
  };
}
