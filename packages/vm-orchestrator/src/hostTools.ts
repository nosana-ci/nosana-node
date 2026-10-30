import { readPciNumaNode, type PciNumaNodeReader } from './pciNuma.js';
import type { VmSpec } from './VmSpec.js';

/** QEMU's x86-64 system emulator: the VM itself. */
export const QEMU_BINARY = 'qemu-system-x86_64';
/** Creates and resizes the qcow2 overlays, and reads their backing files. */
export const QEMU_IMG_BINARY = 'qemu-img';
/** Bridges the guest's vsock connections to the node's `host.sock`. */
export const SOCAT_BINARY = 'socat';
/** Packs the cloud-init NoCloud seed ISO. */
export const ISO_BINARY = 'genisoimage';
/** Pins a VM to its GPU's NUMA node; needed only when that GPU has one. */
export const NUMA_TOOL = 'numactl';

/** The host binaries every VM needs. */
const VM_HOST_TOOLS: readonly string[] = [QEMU_BINARY, QEMU_IMG_BINARY, SOCAT_BINARY, ISO_BINARY];

/**
 * The host binaries a VM of `spec` needs: QEMU's tools, and numactl when its first GPU is on
 * a NUMA node (the boot pins the VM there), so a node can refuse to start without them.
 */
export function requiredHostTools(
  spec: VmSpec,
  readNumaNode: PciNumaNodeReader = readPciNumaNode,
): string[] {
  const [gpu] = spec.gpus;
  const isPinned = gpu !== undefined && readNumaNode(gpu) !== undefined;
  return isPinned ? [...VM_HOST_TOOLS, NUMA_TOOL] : [...VM_HOST_TOOLS];
}
