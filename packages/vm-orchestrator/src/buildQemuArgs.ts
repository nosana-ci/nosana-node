import type { VmSpec } from './VmSpec.js';

/**
 * Filesystem endpoints the booted VM is wired to. These are created by the
 * QemuHypervisor (overlay, seed ISO) and the control sockets it listens on.
 */
export interface QemuPaths {
  /** Per-run qcow2 overlay backing the (immutable) base image. */
  overlay: string;
  /** cloud-init NoCloud seed ISO carrying user-data/meta-data; optional. */
  seedIso?: string;
  /** Unix socket QEMU opens for QMP control. */
  qmpSocket: string;
  /** Unix socket the guest serial console is wired to (our log stream). */
  serialSocket: string;
}

/** A host→guest port forward (QEMU user-net hostfwd). */
export interface PortForward {
  hostPort: number;
  guestPort: number;
}

export interface QemuOptions {
  /** Accelerator — 'kvm' on a Linux host; 'tcg' for emulation in tests/CI. */
  accel?: string;
  /** Machine type. q35 is required for PCI passthrough (GPU phase). */
  machine?: string;
  /** CPU model. 'host' passes the host CPU through (needed under KVM). */
  cpuModel?: string;
  /** Host→guest port forwards added to the user-net device. */
  portForwards?: PortForward[];
  /** Host PCI addresses to attach as VFIO passthrough devices (GPUs). */
  vfioDevices?: string[];
  /**
   * Guest CID for a virtio-vsock device — the channel the guest's `host.sock`
   * bridge connects out on. Omitted => no vsock device.
   */
  guestCid?: number;
  /**
   * OVMF/UEFI firmware. Emitted (as `-bios`) only when GPUs are passed
   * through — the q35 default (SeaBIOS) can't place several large 64-bit GPU
   * BARs.
   */
  biosPath?: string;
}

/**
 * Build the `qemu-system-x86_64` argument vector for a {@link VmSpec}. Pure: it
 * takes already-resolved paths/options and returns args, so the whole QEMU
 * command surface is unit-testable without spawning anything. The binary itself
 * is chosen by the QemuHypervisor.
 *
 * Decisions encoded here:
 * - `-display none` + an explicit serial chardev socket: no GUI, and the guest
 *   console is a unix socket the VmStateManager streams to a log file (rather
 *   than `-nographic`, which would multiplex serial+monitor onto stdio).
 * - `-no-reboot`: a guest `poweroff` makes QEMU exit instead of rebooting.
 * - user-mode networking, with a hostfwd per forwarded port.
 * - GPU passthrough: via the iommufd backend — a shared `iommufd` object plus a
 *   `pcie-root-port` + `vfio-pci,...,iommufd=…,romfile=` per device. Which GPUs
 *   (if any) to pass is decided by the hypervisor from `spec.gpu`; this builder
 *   just emits the devices it is given. NUMA pinning is applied at spawn (the
 *   hypervisor wraps QEMU in `numactl`), not here.
 */
export function buildQemuArgs(
  spec: VmSpec,
  paths: QemuPaths,
  opts: QemuOptions = {},
): string[] {
  const accel = opts.accel ?? 'kvm';
  const machine = opts.machine ?? 'q35';
  const cpuModel = opts.cpuModel ?? 'host';

  const args = [
    '-machine', `${machine},accel=${accel}`,
    '-cpu', cpuModel,
    '-smp', String(spec.vcpus),
    '-m', String(spec.memoryMiB),
    '-display', 'none',
    '-no-reboot',
  ];

  if (opts.biosPath && (opts.vfioDevices?.length ?? 0) > 0) {
    // A GPU VM boots UEFI (OVMF): the q35 default (SeaBIOS) can't place several
    // large 64-bit GPU BARs, so only ~2 of N GPUs initialise. OVMF auto-sizes
    // the 64-bit MMIO window to fit them all. Left to the default firmware when
    // there are no GPUs, so a BIOS-only image boots as before.
    args.push('-bios', opts.biosPath);
  }

  // Root disk (+ optional cloud-init seed). The overlay bypasses the host page
  // cache (cache=none): the guest already caches its own disk, and a host copy
  // of every guest write only competes with guest RAM for memory.
  args.push('-drive', `file=${paths.overlay},if=virtio,format=qcow2,cache=none`);
  if (paths.seedIso) {
    args.push(
      '-drive',
      `file=${paths.seedIso},if=virtio,format=raw,readonly=on`,
    );
  }

  // User-mode networking with hostfwd for each forwarded port (host→guest), so
  // a guest service is reachable at 127.0.0.1:<hostPort> on the node with no
  // bridge/tap/privileges.
  // IPv4 only: user-net otherwise hands the guest an IPv6 address and route
  // that go nowhere on an IPv4-only host, so a lookup that returns only AAAA
  // fails as "network is unreachable" instead of using IPv4.
  const hostfwds = (opts.portForwards ?? [])
    .map((f) => `,hostfwd=tcp:127.0.0.1:${f.hostPort}-:${f.guestPort}`)
    .join('');
  args.push(
    '-netdev',
    `user,id=net0,ipv6=off${hostfwds}`,
    '-device',
    'virtio-net-pci,netdev=net0',
  );

  // Guest serial console -> unix socket the VmStateManager streams.
  args.push(
    '-chardev',
    `socket,id=serial0,path=${paths.serialSocket},server=on,wait=off`,
    '-serial',
    'chardev:serial0',
  );

  // QMP control socket (capabilities handshake, powerdown).
  args.push('-qmp', `unix:${paths.qmpSocket},server=on,wait=off`);

  // virtio-vsock: the guest bridges its `host.sock` out over vsock to the host
  // (CID 2), with no network involved.
  if (opts.guestCid !== undefined) {
    args.push('-device', `vhost-vsock-pci,guest-cid=${opts.guestCid}`);
  }

  // GPU passthrough via the modern iommufd backend: one shared iommufd object,
  // then a dedicated pcie-root-port per GPU with the vfio-pci device behind it.
  // `romfile=` suppresses the option ROM (the guest drives the GPU with its own
  // driver, and a ROM BAR can block passthrough).
  // Each root port needs a UNIQUE `chassis`: it defaults to 0, so a second port
  // would collide on the PCIe chassis/slot registry and QEMU aborts the boot with
  // "Can't add chassis slot, error -16" — only surfaces with >1 GPU passed through.
  // NOTE: do NOT pin the 64-bit MMIO window (X-PciMmio64Mb / pci-hole64-size).
  // QEMU/OVMF auto-size the 64-bit hole to fit even eight 128 GiB-BAR GPUs; an
  // explicit size instead placed the BARs where the guest driver couldn't bring
  // the GPUs up (verified against raw QEMU — the default window works, a pinned
  // one does not).
  const vfioDevices = opts.vfioDevices ?? [];
  if (vfioDevices.length > 0) {
    args.push('-object', 'iommufd,id=iommufd0');
    vfioDevices.forEach((bdf, i) => {
      const port = `pcie.gpu${i}`;
      args.push('-device', `pcie-root-port,id=${port},bus=pcie.0,chassis=${i + 1}`);
      args.push(
        '-device',
        `vfio-pci,host=${bdf},bus=${port},iommufd=iommufd0,romfile=`,
      );
    });
  }

  return args;
}
