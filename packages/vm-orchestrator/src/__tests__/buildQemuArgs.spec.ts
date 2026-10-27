import { describe, expect, it } from 'vitest';
import type { VmSpec } from '../VmSpec.js';
import { buildQemuArgs, type QemuPaths } from '../buildQemuArgs.js';

const spec: VmSpec = {
  vcpus: 2,
  memoryMiB: 2048,
  gpu: false,
  expose: [],
};

const paths: QemuPaths = {
  overlay: '/run/vm/overlay.qcow2',
  seedIso: '/run/vm/seed.iso',
  qmpSocket: '/run/vm/qmp.sock',
  serialSocket: '/run/vm/serial.sock',
};

/** Find the value following a flag in the arg vector (e.g. flagValue(args, '-m')). */
function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

/** All values that follow repeated occurrences of a flag (e.g. every -drive). */
function flagValues(args: string[], flag: string): string[] {
  return args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
}

describe('buildQemuArgs', () => {
  it('maps the spec to smp/memory and the qcow2 overlay', () => {
    const args = buildQemuArgs(spec, paths);
    expect(flagValue(args, '-smp')).toBe('2');
    expect(flagValue(args, '-m')).toBe('2048');
    expect(flagValues(args, '-drive')).toContain(
      'file=/run/vm/overlay.qcow2,if=virtio,format=qcow2,cache=none',
    );
  });

  it('wires the serial console and QMP control sockets', () => {
    const args = buildQemuArgs(spec, paths);
    expect(args).toContain('chardev:serial0');
    expect(args.join(' ')).toContain(
      'socket,id=serial0,path=/run/vm/serial.sock,server=on,wait=off',
    );
    expect(flagValue(args, '-qmp')).toBe(
      'unix:/run/vm/qmp.sock,server=on,wait=off',
    );
  });

  it('attaches a virtio-vsock device when a guest CID is given', () => {
    const args = buildQemuArgs(spec, paths, { guestCid: 42 });
    expect(flagValues(args, '-device')).toContain(
      'vhost-vsock-pci,guest-cid=42',
    );
  });

  it('attaches no vsock device by default', () => {
    expect(buildQemuArgs(spec, paths).join(' ')).not.toContain('vhost-vsock');
  });

  it('attaches the cloud-init seed as a read-only drive when present', () => {
    expect(flagValues(buildQemuArgs(spec, paths), '-drive')).toContain(
      'file=/run/vm/seed.iso,if=virtio,format=raw,readonly=on',
    );
  });

  it('omits the seed drive when no seed ISO is given', () => {
    const { seedIso, ...noSeed } = paths;
    const drives = flagValues(buildQemuArgs(spec, noSeed), '-drive');
    expect(drives).toHaveLength(1);
    expect(drives[0]).toContain('overlay.qcow2');
  });

  it('uses kvm + no-reboot + headless display by default', () => {
    const args = buildQemuArgs(spec, paths);
    expect(flagValue(args, '-machine')).toBe('q35,accel=kvm');
    expect(flagValue(args, '-display')).toBe('none');
    expect(args).toContain('-no-reboot');
  });

  it('allows the accelerator to be overridden (tcg for emulation)', () => {
    const args = buildQemuArgs(spec, paths, { accel: 'tcg' });
    expect(flagValue(args, '-machine')).toBe('q35,accel=tcg');
  });

  it('uses a plain IPv4-only user-net device when nothing is exposed', () => {
    expect(flagValue(buildQemuArgs(spec, paths), '-netdev')).toBe('user,id=net0,ipv6=off');
  });

  it('adds a hostfwd per port forward to the user-net device', () => {
    const args = buildQemuArgs(spec, paths, {
      portForwards: [
        { hostPort: 50000, guestPort: 80 },
        { hostPort: 50001, guestPort: 443 },
      ],
    });
    const netdev = flagValue(args, '-netdev');
    expect(netdev).toContain('hostfwd=tcp:127.0.0.1:50000-:80');
    expect(netdev).toContain('hostfwd=tcp:127.0.0.1:50001-:443');
  });

  it('passes through GPUs via iommufd + a pcie-root-port per device', () => {
    const args = buildQemuArgs(spec, paths, {
      vfioDevices: ['0000:01:00.0', '0000:02:00.0'],
    });
    const joined = args.join(' ');
    // one shared iommufd backend object...
    expect(flagValues(args, '-object')).toContain('iommufd,id=iommufd0');
    // ...and a dedicated root port (with a unique chassis) + vfio-pci (romfile
    // suppressed) per GPU.
    expect(joined).toContain(
      '-device pcie-root-port,id=pcie.gpu0,bus=pcie.0,chassis=1',
    );
    expect(joined).toContain(
      '-device vfio-pci,host=0000:01:00.0,bus=pcie.gpu0,iommufd=iommufd0,romfile=',
    );
    expect(joined).toContain(
      '-device pcie-root-port,id=pcie.gpu1,bus=pcie.0,chassis=2',
    );
    expect(joined).toContain(
      '-device vfio-pci,host=0000:02:00.0,bus=pcie.gpu1,iommufd=iommufd0,romfile=',
    );
    // The 64-bit MMIO window is left to QEMU/OVMF auto-sizing — pinning it broke
    // GPU init in the guest, so no X-PciMmio64Mb / pci-hole64-size is emitted.
    expect(joined).not.toContain('X-PciMmio64Mb');
    expect(joined).not.toContain('pci-hole64-size');
  });

  it('boots OVMF on a GPU VM (SeaBIOS cannot place large GPU BARs)', () => {
    const withGpu = buildQemuArgs(spec, paths, {
      vfioDevices: ['0000:01:00.0'],
      biosPath: '/usr/share/ovmf/OVMF.fd',
    }).join(' ');
    expect(withGpu).toContain('-bios /usr/share/ovmf/OVMF.fd');
    // ...but a GPU-less VM keeps the q35 default firmware (BYO BIOS images boot).
    const noGpu = buildQemuArgs(spec, paths, {
      biosPath: '/usr/share/ovmf/OVMF.fd',
    }).join(' ');
    expect(noGpu).not.toContain('-bios');
  });

  it('attaches no vfio device or iommufd object by default', () => {
    const joined = buildQemuArgs(spec, paths).join(' ');
    expect(joined).not.toContain('vfio-pci');
    expect(joined).not.toContain('iommufd');
  });

  it('defaults -cpu to host', () => {
    expect(flagValue(buildQemuArgs(spec, paths), '-cpu')).toBe('host');
  });

  it('keeps the plain virtio device forms', () => {
    const args = buildQemuArgs(spec, paths, { guestCid: 7 });
    const joined = args.join(' ');
    expect(joined).not.toContain('iommu_platform');
    expect(joined).toContain('virtio-net-pci,netdev=net0');
    expect(joined).toContain('vhost-vsock-pci,guest-cid=7');
  });
});
