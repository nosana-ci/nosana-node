import fs from 'fs';
import path from 'path';

/** A PCI device and the driver it is bound to; none when undefined. */
interface PciFunction {
  device: string;
  driver?: string;
}

/** The driver a PCI device is bound to; undefined when it has none. */
export function readPciDriver(pciRoot: string, device: string): string | undefined {
  try {
    return path.basename(fs.readlinkSync(path.join(pciRoot, 'devices', device, 'driver')));
  } catch {
    return undefined;
  }
}

/** The PCI slot of a device: its BDF without the function (`0000:01:00.0` → `0000:01:00`). */
export function pciSlot(bdf: string): string {
  return bdf.slice(0, bdf.lastIndexOf('.'));
}

/** Whether a device is a function of that slot. */
export function isInSlot(device: string, slot: string): boolean {
  return device.startsWith(`${slot}.`);
}

/** Every function of the GPU's PCI slot (the GPU and its HDMI audio), in BDF order. */
export function readSlotFunctions(pciRoot: string, gpu: string): PciFunction[] {
  const slot = pciSlot(gpu);
  return readDirNames(path.join(pciRoot, 'devices'))
    .filter((device) => isInSlot(device, slot))
    .sort()
    .map((device) => ({ device, driver: readPciDriver(pciRoot, device) }));
}

/**
 * The paths of a vfio-pci device's VFIO nodes (`<vfioDevicesDir>/vfioN`), as sysfs names them
 * under its `vfio-dev`. None for a device off vfio-pci, or on a kernel without VFIO cdev.
 */
export function readVfioDeviceNodes(
  pciRoot: string,
  vfioDevicesDir: string,
  device: string,
): string[] {
  return readDirNames(path.join(pciRoot, 'devices', device, 'vfio-dev')).map((name) =>
    path.join(vfioDevicesDir, name),
  );
}

/** Why a vfio-pci GPU has no VFIO node: the kernel lacks what iommufd passthrough opens. */
export function missingVfioNodeMessage(gpu: string): string {
  return (
    `GPU ${gpu} has no VFIO device node: QEMU's iommufd passthrough needs a kernel with ` +
    'VFIO cdev support (CONFIG_VFIO_DEVICE_CDEV, Linux 6.6 or newer)'
  );
}

function readDirNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
