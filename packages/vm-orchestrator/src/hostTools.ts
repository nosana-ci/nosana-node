/** QEMU's x86-64 system emulator: the VM itself. */
export const QEMU_BINARY = 'qemu-system-x86_64';
/** Creates and resizes the qcow2 overlays, and reads their backing files. */
export const QEMU_IMG_BINARY = 'qemu-img';
/** Bridges the guest's vsock connections to the node's `host.sock`. */
export const SOCAT_BINARY = 'socat';
/** Packs the cloud-init NoCloud seed ISO. */
export const ISO_BINARY = 'genisoimage';

/** The host binaries a VM node runs. */
export const VM_HOST_TOOLS: readonly string[] = [
  QEMU_BINARY,
  QEMU_IMG_BINARY,
  SOCAT_BINARY,
  ISO_BINARY,
];

/** Pins a VM to a NUMA node; needed only when one is in play. */
export const NUMA_TOOL = 'numactl';
