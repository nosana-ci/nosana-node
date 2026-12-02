import { describe, expect, it } from 'vitest';
import type { VmSpec } from '../VmSpec.js';
import { buildQemuArgs, type QemuPaths } from '../buildQemuArgs.js';

const spec: VmSpec = {
  vcpus: 2,
  memoryMiB: 2048,
  gpus: [],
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
    expect(flagValue(args, '-qmp')).toBe('unix:/run/vm/qmp.sock,server=on,wait=off');
  });

  it('attaches a virtio-vsock device when a guest CID is given', () => {
    const args = buildQemuArgs(spec, paths, { guestCid: 42 });
    expect(flagValues(args, '-device')).toContain('vhost-vsock-pci,guest-cid=42');
  });

  it('attaches no vsock device by default', () => {
    expect(buildQemuArgs(spec, paths).join(' ')).not.toContain('vhost-vsock');
  });

  it('attaches the cloud-init seed as a read-only drive when present', () => {
    expect(flagValues(buildQemuArgs(spec, paths), '-drive')).toContain(
      'file=/run/vm/seed.iso,if=virtio,format=raw,readonly=on',
    );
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

  it('uses a plain IPv4-only user-net device when no API port is given', () => {
    expect(flagValue(buildQemuArgs(spec, paths), '-netdev')).toBe('user,id=net0,ipv6=off');
  });

  it('forwards the API host port to the job runtime in the guest', () => {
    const args = buildQemuArgs(spec, paths, { apiHostPort: 50000 });
    expect(flagValue(args, '-netdev')).toBe(
      'user,id=net0,ipv6=off,hostfwd=tcp:127.0.0.1:50000-:8080',
    );
  });

  it('passes through the spec’s GPUs via iommufd + a pcie-root-port per device', () => {
    const args = buildQemuArgs({ ...spec, gpus: ['0000:01:00.0', '0000:02:00.0'] }, paths);
    const joined = args.join(' ');
    // one shared iommufd backend object...
    expect(flagValues(args, '-object')).toContain('iommufd,id=iommufd0');
    // ...and a dedicated root port (with a unique chassis) + vfio-pci (romfile
    // suppressed) per GPU.
    expect(joined).toContain('-device pcie-root-port,id=pcie.gpu0,bus=pcie.0,chassis=1');
    expect(joined).toContain(
      '-device vfio-pci,host=0000:01:00.0,bus=pcie.gpu0,iommufd=iommufd0,romfile=',
    );
    expect(joined).toContain('-device pcie-root-port,id=pcie.gpu1,bus=pcie.0,chassis=2');
    expect(joined).toContain(
      '-device vfio-pci,host=0000:02:00.0,bus=pcie.gpu1,iommufd=iommufd0,romfile=',
    );
    // The 64-bit MMIO window is left to QEMU/OVMF auto-sizing — pinning it broke
    // GPU init in the guest, so no X-PciMmio64Mb / pci-hole64-size is emitted.
    expect(joined).not.toContain('X-PciMmio64Mb');
    expect(joined).not.toContain('pci-hole64-size');
  });

  it('boots OVMF on a GPU VM (SeaBIOS cannot place large GPU BARs)', () => {
    const withGpu = buildQemuArgs({ ...spec, gpus: ['0000:01:00.0'] }, paths, {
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

describe('buildQemuArgs for a confidential VM', () => {
  const confidential: VmSpec = { vcpus: 16, memoryMiB: 90112, gpus: [], confidential: true };
  const OVMF = '/usr/share/ovmf/OVMF.fd';
  const VIRTIO_PROPS = 'iommu_platform=on,disable-legacy=on,romfile=';

  it('launches the SEV-SNP guest the CC hosts run, GPU and all', () => {
    const args = buildQemuArgs({ ...confidential, gpus: ['0000:75:00.0'] }, paths, {
      guestCid: 6,
      biosPath: OVMF,
    });
    expect(args.join(' ')).toBe(
      [
        '-machine q35,accel=kvm,confidential-guest-support=sev0 -cpu host -smp 16 -m 90112',
        '-display none -no-reboot',
        '-object sev-snp-guest,id=sev0,cbitpos=51,reduced-phys-bits=1,policy=196608',
        `-bios ${OVMF}`,
        '-drive file=/run/vm/overlay.qcow2,if=none,id=disk0,format=qcow2,cache=none',
        `-device virtio-blk-pci,drive=disk0,${VIRTIO_PROPS}`,
        '-drive file=/run/vm/seed.iso,if=none,id=seed,format=raw,readonly=on',
        `-device virtio-blk-pci,drive=seed,${VIRTIO_PROPS}`,
        '-netdev user,id=net0,ipv6=off',
        `-device virtio-net-pci,netdev=net0,${VIRTIO_PROPS}`,
        '-chardev socket,id=serial0,path=/run/vm/serial.sock,server=on,wait=off',
        '-serial chardev:serial0 -qmp unix:/run/vm/qmp.sock,server=on,wait=off',
        `-device vhost-vsock-pci,guest-cid=6,${VIRTIO_PROPS}`,
        '-object iommufd,id=iommufd0',
        '-device pcie-root-port,id=pcie.gpu0,bus=pcie.0,chassis=1',
        '-device vfio-pci,host=0000:75:00.0,bus=pcie.gpu0,iommufd=iommufd0,romfile=',
      ].join(' '),
    );
  });

  it('boots OVMF without GPUs too: the firmware runs the SEV-SNP launch', () => {
    expect(flagValue(buildQemuArgs(confidential, paths, { biosPath: OVMF }), '-bios')).toBe(OVMF);
  });

  it('refuses to build a confidential VM without firmware', () => {
    expect(() => buildQemuArgs(confidential, paths)).toThrow(/confidential VM boots OVMF/);
  });

  it('launches no SEV-SNP guest for a plain VM', () => {
    const joined = buildQemuArgs(spec, paths, { biosPath: OVMF, guestCid: 6 }).join(' ');
    expect(joined).not.toContain('sev');
    expect(joined).not.toContain('confidential-guest-support');
  });
});
