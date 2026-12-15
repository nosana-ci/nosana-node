import { execFileSync } from 'child_process';

import { readGpuNumaNodes, readPciNumaNode, type PciNumaNodeReader } from './pciNuma.js';
import type { VmSpec } from './VmSpec.js';

/** QEMU's x86-64 system emulator: the VM itself. */
export const QEMU_BINARY = 'qemu-system-x86_64';
/** Creates and resizes the qcow2 overlays, and reads their backing files. */
export const QEMU_IMG_BINARY = 'qemu-img';
/** Bridges the guest's vsock connections to the node's `host.sock`. */
export const SOCAT_BINARY = 'socat';
/** Packs the cloud-init NoCloud seed ISO. */
export const ISO_BINARY = 'genisoimage';
/** Pins or interleaves a VM across its GPUs' NUMA nodes; needed only when a GPU has one. */
export const NUMA_TOOL = 'numactl';

/** The host binaries every VM needs. */
const VM_HOST_TOOLS: readonly string[] = [QEMU_BINARY, QEMU_IMG_BINARY, SOCAT_BINARY, ISO_BINARY];

/**
 * The host binaries a VM of `spec` needs: QEMU's tools, and numactl when any of its GPUs is
 * on a NUMA node (the boot pins or interleaves the VM there), so a node can refuse to start
 * without them.
 */
export function requiredHostTools(
  spec: VmSpec,
  readNumaNode: PciNumaNodeReader = readPciNumaNode,
): string[] {
  const hasNuma = readGpuNumaNodes(spec.gpus, readNumaNode).length > 0;
  return hasNuma ? [...VM_HOST_TOOLS, NUMA_TOOL] : [...VM_HOST_TOOLS];
}

/** Runs a host binary and answers its stdout; throws when it cannot run or fails. */
export type RunSync = (command: string, args: string[]) => string;

/**
 * Whether the host's QEMU can pass GPUs through as the VMs do, by its iommufd backend
 * (QEMU 9.0 or newer): its list of creatable objects names `iommufd`. False when QEMU cannot
 * run.
 */
export function qemuSupportsIommufd(run: RunSync = runSync): boolean {
  try {
    return /^\s*iommufd\s*$/m.test(run(QEMU_BINARY, ['-object', 'help']));
  } catch {
    return false;
  }
}

/**
 * The oldest QEMU that boots an SEV-SNP guest with a GPU passed through by VFIO. An SNP guest's
 * memory is private (guest_memfd), and only 10.1 lets VFIO map it: 10.0 boots the guest but
 * exits at the GPU with "Cannot set discarding of RAM broken: Device or resource busy".
 */
const MIN_SEV_SNP_QEMU = { major: 10, minor: 1 };

/**
 * The host's QEMU version string (e.g. `10.2.0`), read from `qemu-system-x86_64 --version`.
 * Undefined when QEMU cannot run or names no version.
 */
export function readQemuVersion(run: RunSync = runSync): string | undefined {
  let banner: string;
  try {
    banner = run(QEMU_BINARY, ['--version']);
  } catch {
    return undefined;
  }
  return /version (\d+\.\d+(?:\.\d+)?)/.exec(banner)?.[1];
}

/**
 * Whether the host's QEMU can boot the confidential VMs: SEV-SNP with VFIO passthrough needs
 * QEMU 10.1 or newer, read from `--version`. False when QEMU cannot run or names no version.
 */
export function qemuSupportsSevSnp(run: RunSync = runSync): boolean {
  const version = readQemuVersion(run);
  if (!version) return false;
  const [major, minor] = version.split('.').map(Number);
  if (major !== MIN_SEV_SNP_QEMU.major) return major > MIN_SEV_SNP_QEMU.major;
  return minor >= MIN_SEV_SNP_QEMU.minor;
}

function runSync(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}
