import type { VmSpec } from './VmSpec.js';

/** The guest port the job runtime serves its API on, forwarded to a host port. */
export const JOB_RUNTIME_GUEST_PORT = 8080;
/** The accelerator a VM runs under unless told otherwise. */
export const DEFAULT_ACCEL = 'kvm';
/** Machine type. q35 is required for PCI passthrough (GPUs). */
const MACHINE = 'q35';
/** CPU model. 'host' passes the host CPU through (needed under KVM). */
const CPU_MODEL = 'host';
/**
 * The SEV-SNP launch of a confidential VM. Every SNP-capable EPYC (Zen 3 and later) puts the
 * memory-encryption bit at 51 and reduces the physical address width by 1; the policy is SNP's
 * required bit 17 with SMT allowed (bit 16), 0x30000.
 */
const SEV_SNP_GUEST = `sev-snp-guest,id=sev0,cbitpos=51,reduced-phys-bits=1,policy=${0x30000}`;
/**
 * A confidential guest's memory is private by default, and a virtio device may only DMA into
 * pages the guest shared: `iommu_platform=on` routes its DMA through the guest's DMA API, which
 * shares them, `disable-legacy=on` makes it a modern virtio device and `romfile=` drops its
 * option ROM. Without them a confidential VM with a GPU passed through aborts at boot ("Failed
 * to notify the listener the state change to shared").
 */
const CONFIDENTIAL_VIRTIO_PROPS = ',iommu_platform=on,disable-legacy=on,romfile=';

/** The files and sockets in the work dir a VM is wired to. */
export interface QemuPaths {
  /** Per-run qcow2 overlay backing the (immutable) base image. */
  overlay: string;
  /** cloud-init NoCloud seed ISO carrying user-data/meta-data. */
  seedIso: string;
  /** Unix socket QEMU opens for QMP control. */
  qmpSocket: string;
  /** Unix socket the guest serial console is wired to (our log stream). */
  serialSocket: string;
}

/** The devices and host wiring a VM is booted with. */
export interface QemuOptions {
  /** Accelerator: 'kvm' (default) on a Linux host; 'tcg' for emulation in tests/CI. */
  accel?: string;
  /** Host port forwarded to the job runtime's API ({@link JOB_RUNTIME_GUEST_PORT}). */
  apiHostPort?: number;
  /** Guest CID of a virtio-vsock device, the guest's `host.sock` channel; none when omitted. */
  guestCid?: number;
  /** OVMF/UEFI firmware, booted by a confidential VM or one with GPUs (see firmwareArgs). */
  biosPath?: string;
}

/**
 * The `qemu-system-x86_64` argument vector for a {@link VmSpec}, its GPUs attached as VFIO
 * passthrough devices, as an AMD SEV-SNP guest when the spec is confidential. Pure, so the
 * whole QEMU command surface is unit-testable; the hypervisor picks the binary and applies
 * NUMA pinning at spawn. Throws for a confidential VM without firmware: it can only boot OVMF.
 */
export function buildQemuArgs(spec: VmSpec, paths: QemuPaths, opts: QemuOptions = {}): string[] {
  const { accel = DEFAULT_ACCEL, apiHostPort, guestCid, biosPath } = opts;
  const virtioProps = spec.confidential ? CONFIDENTIAL_VIRTIO_PROPS : '';
  return [
    ...machineArgs(spec, accel),
    ...firmwareArgs(biosPath, spec),
    ...diskArgs(paths, virtioProps),
    ...networkArgs(apiHostPort, virtioProps),
    ...consoleArgs(paths),
    ...vsockArgs(guestCid, virtioProps),
    ...vfioArgs(spec.gpus),
  ];
}

/**
 * Machine, CPU and memory, headless: `-display none` with the console on a
 * socket (see consoleArgs) rather than `-nographic`, which would multiplex
 * serial and monitor onto stdio. `-no-reboot` makes a guest `poweroff` exit
 * QEMU instead of rebooting. A confidential VM's machine is backed by the
 * SEV-SNP launch object.
 */
function machineArgs(spec: VmSpec, accel: string): string[] {
  const machine = spec.confidential
    ? `${MACHINE},accel=${accel},confidential-guest-support=sev0`
    : `${MACHINE},accel=${accel}`;
  const confidentialGuest = spec.confidential ? ['-object', SEV_SNP_GUEST] : [];
  return [
    '-machine',
    machine,
    '-cpu',
    CPU_MODEL,
    '-smp',
    String(spec.vcpus),
    '-m',
    String(spec.memoryMiB),
    '-display',
    'none',
    '-no-reboot',
    ...confidentialGuest,
  ];
}

/**
 * A GPU VM boots UEFI (OVMF): the q35 default (SeaBIOS) can't place several
 * large 64-bit GPU BARs, so only ~2 of N GPUs initialise, while OVMF sizes the
 * 64-bit MMIO window to fit them all. A confidential VM boots OVMF, which runs
 * the SEV-SNP launch, with or without GPUs. Any other VM keeps the default
 * firmware, so a BIOS-only image boots as before.
 */
function firmwareArgs(biosPath: string | undefined, spec: VmSpec): string[] {
  if (spec.confidential) {
    if (!biosPath) throw new Error('a confidential VM boots OVMF firmware, and this host has none');
    return ['-bios', biosPath];
  }
  if (!biosPath || spec.gpus.length === 0) return [];
  return ['-bios', biosPath];
}

/**
 * The root disk and the cloud-init seed. The overlay bypasses the host page
 * cache (cache=none): the guest already caches its own disk, and a host copy
 * of every guest write only competes with guest RAM for memory. A confidential
 * VM's disks carry `virtioProps`, which the `if=virtio` shorthand cannot, so
 * they are spelled out as a drive and its virtio-blk device.
 */
function diskArgs(paths: QemuPaths, virtioProps: string): string[] {
  if (!virtioProps) {
    return [
      '-drive',
      `file=${paths.overlay},if=virtio,format=qcow2,cache=none`,
      '-drive',
      `file=${paths.seedIso},if=virtio,format=raw,readonly=on`,
    ];
  }
  return [
    '-drive',
    `file=${paths.overlay},if=none,id=disk0,format=qcow2,cache=none`,
    '-device',
    `virtio-blk-pci,drive=disk0${virtioProps}`,
    '-drive',
    `file=${paths.seedIso},if=none,id=seed,format=raw,readonly=on`,
    '-device',
    `virtio-blk-pci,drive=seed${virtioProps}`,
  ];
}

/**
 * User-mode networking, with a hostfwd that makes the job API reachable at
 * 127.0.0.1:<apiHostPort> on the node with no bridge, tap or privileges. IPv4
 * only: user-net otherwise hands the guest an IPv6 address and route that go
 * nowhere on an IPv4-only host, so a lookup that returns only AAAA fails as
 * "network is unreachable" instead of using IPv4.
 */
function networkArgs(apiHostPort: number | undefined, virtioProps: string): string[] {
  const hostfwd =
    apiHostPort === undefined
      ? ''
      : `,hostfwd=tcp:127.0.0.1:${apiHostPort}-:${JOB_RUNTIME_GUEST_PORT}`;
  return [
    '-netdev',
    `user,id=net0,ipv6=off${hostfwd}`,
    '-device',
    `virtio-net-pci,netdev=net0${virtioProps}`,
  ];
}

/** The guest serial console on the socket VmStateManager streams, and the QMP socket. */
function consoleArgs(paths: QemuPaths): string[] {
  return [
    '-chardev',
    `socket,id=serial0,path=${paths.serialSocket},server=on,wait=off`,
    '-serial',
    'chardev:serial0',
    '-qmp',
    `unix:${paths.qmpSocket},server=on,wait=off`,
  ];
}

/** virtio-vsock: the guest bridges its `host.sock` out to the host (CID 2), no network involved. */
function vsockArgs(guestCid: number | undefined, virtioProps: string): string[] {
  if (guestCid === undefined) return [];
  return ['-device', `vhost-vsock-pci,guest-cid=${guestCid}${virtioProps}`];
}

/**
 * GPU passthrough via the iommufd backend: one shared iommufd object, then a
 * pcie-root-port per GPU with the vfio-pci device behind it. `romfile=`
 * suppresses the option ROM (the guest driver drives the GPU, and a ROM BAR
 * can block passthrough). Each root port needs a unique `chassis`: it defaults
 * to 0, so a second port collides and QEMU aborts with "Can't add chassis
 * slot, error -16".
 *
 * The 64-bit MMIO window (X-PciMmio64Mb / pci-hole64-size) is deliberately not
 * pinned: QEMU/OVMF size it to fit even eight 128 GiB-BAR GPUs, while an
 * explicit size placed the BARs where the guest driver couldn't bring the GPUs
 * up (verified against raw QEMU).
 */
function vfioArgs(gpus: string[]): string[] {
  if (gpus.length === 0) return [];
  return [
    '-object',
    'iommufd,id=iommufd0',
    ...gpus.flatMap((bdf, i) => [
      '-device',
      `pcie-root-port,id=pcie.gpu${i},bus=pcie.0,chassis=${i + 1}`,
      '-device',
      `vfio-pci,host=${bdf},bus=pcie.gpu${i},iommufd=iommufd0,romfile=`,
    ]),
  ];
}
