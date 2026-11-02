import fs from 'fs';

import { VFIO_DRIVER } from '../hostDevices.js';
import { missingVfioNodeMessage, readSlotFunctions, readVfioDeviceNodes } from '../pciSysfs.js';
import { canOpen, cannotOpenMessage, type VmHostAccess } from './VmHostAccess.js';

/**
 * What stops the user from passing the GPUs through. Root binds them as the VM boots; a user
 * needs them on vfio-pci already, their VFIO nodes and iommufd open to it.
 */
export function gpuProblems(gpus: string[], host: VmHostAccess): string[] {
  return [...gpus.flatMap((gpu) => problemsOfGpu(gpu, host)), ...iommufdProblems(host)];
}

function problemsOfGpu(gpu: string, host: VmHostAccess): string[] {
  const offVfio = readSlotFunctions(host.pciRoot, gpu).filter(
    ({ driver }) => driver !== VFIO_DRIVER,
  );
  if (offVfio.length > 0) {
    if (host.isRoot) return [];
    const drivers = offVfio.map(({ device, driver }) => `${device} on ${driver ?? 'no driver'}`);
    return [
      `GPU ${gpu} is not on vfio-pci (${drivers.join(', ')}), and binding it needs root: ` +
        'bind it to vfio-pci beforehand',
    ];
  }
  const nodes = readVfioDeviceNodes(host.pciRoot, host.vfioDevicesDir, gpu);
  if (nodes.length === 0) return [missingVfioNodeMessage(gpu)];
  return nodes
    .filter((node) => !canOpen(host, node))
    .map((node) => cannotOpenMessage(node, ` (GPU ${gpu})`));
}

function iommufdProblems(host: VmHostAccess): string[] {
  const device = host.iommufdDevice;
  if (!fs.existsSync(device)) {
    // Root loads the module as the VM boots.
    if (host.isRoot) return [];
    return [
      `${device} is missing, and loading the iommufd module needs root: load it as root ` +
        '(modprobe iommufd)',
    ];
  }
  return canOpen(host, device) ? [] : [cannotOpenMessage(device)];
}
