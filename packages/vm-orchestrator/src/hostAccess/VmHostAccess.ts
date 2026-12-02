import fs from 'fs';

import {
  IOMMUFD_DEVICE,
  KVM_DEVICE,
  SEV_DEVICE,
  SYSFS_PCI_ROOT,
  VFIO_DEVICES_DIR,
  VSOCK_DEVICE,
} from '../hostDevices.js';
import { readMemlockLimit } from '../memlockLimit.js';

/** What the node's user may do on the host; tests inject a fake one. */
export interface VmHostAccess {
  /** Whether the node runs as root, which may bind GPUs, load modules and lock any memory. */
  isRoot: boolean;
  /** The sysfs PCI root (`/sys/bus/pci`). */
  pciRoot: string;
  kvmDevice: string;
  vsockDevice: string;
  iommufdDevice: string;
  sevDevice: string;
  /** Where the kernel puts each vfio-pci device's node (`/dev/vfio/devices`). */
  vfioDevicesDir: string;
  /** Whether the node's user may access `file` in `mode` (fs.constants R_OK, W_OK, X_OK). */
  canAccess: (file: string, mode: number) => boolean;
  /** The soft locked-memory limit in bytes; Infinity unlimited, undefined unknown. */
  memlockLimitBytes: () => number | undefined;
}

/** The real host, as the node's user. */
export function defaultVmHostAccess(): VmHostAccess {
  return {
    isRoot: process.geteuid?.() === 0,
    pciRoot: SYSFS_PCI_ROOT,
    kvmDevice: KVM_DEVICE,
    vsockDevice: VSOCK_DEVICE,
    iommufdDevice: IOMMUFD_DEVICE,
    sevDevice: SEV_DEVICE,
    vfioDevicesDir: VFIO_DEVICES_DIR,
    canAccess,
    memlockLimitBytes: () => readMemlockLimit(),
  };
}

/** Whether the user may open a device for reading and writing, as QEMU does. */
export function canOpen(host: VmHostAccess, device: string): boolean {
  return host.canAccess(device, fs.constants.R_OK | fs.constants.W_OK);
}

/** A device that exists but the user cannot open, and how to let it. */
export function cannotOpenMessage(device: string, owner = ''): string {
  return `cannot open ${device}${owner}: give the kvm group read-write access to it`;
}

function canAccess(file: string, mode: number): boolean {
  try {
    fs.accessSync(file, mode);
    return true;
  } catch {
    return false;
  }
}
