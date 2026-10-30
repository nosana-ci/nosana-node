import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';

import { findNvidiaHolders, releaseNvidiaPersistence } from './nvidiaHolders.js';
import { runToCompletion } from './processes.js';
import { describeError, pathExists } from './util.js';

/** Where sysfs lists PCI devices and their drivers. */
const SYSFS_PCI_ROOT = '/sys/bus/pci';
/** The iommufd device QEMU's GPU passthrough opens (see buildQemuArgs). */
const IOMMUFD_DEVICE = '/dev/iommu';
/** The driver a passed-through device must be bound to. */
const VFIO_DRIVER = 'vfio-pci';
/** The driver whose GPUs are checked for users before they are taken. */
const NVIDIA_DRIVER = 'nvidia';
/** PCI class prefix of a PCI bridge, which VFIO lets share a group with a passed device. */
const BRIDGE_CLASS_PREFIX = '0x0604';
/** How long a sysfs write may take: a driver's unbind blocks while its device is held. */
const SYSFS_WRITE_TIMEOUT_MS = 30_000;

/** Where and how GPUs are bound to vfio-pci; tests inject a fake host. */
export interface VfioHost {
  /** The sysfs PCI root (`/sys/bus/pci`). */
  pciRoot: string;
  /** The iommufd device (`/dev/iommu`), present once the iommufd module is loaded. */
  iommufdDevice: string;
  /** Loads a kernel module (`modprobe`). */
  loadModule: (name: string) => Promise<void>;
  /** Writes `value` to a sysfs file, failing when the write does not finish in time. */
  writeSysfs: (file: string, value: string) => Promise<void>;
  /** The processes holding an NVIDIA GPU's device open, as `<pid> (<command>)`. */
  findHolders: (bdf: string) => Promise<string[]>;
  /** Asks the NVIDIA persistence daemon to let go of a GPU; best effort. */
  releasePersistence: (bdf: string) => Promise<void>;
}

/** Binds GPUs to vfio-pci; the hypervisor's default. */
export type VfioBinder = (gpus: string[]) => Promise<void>;

/**
 * Makes each GPU passable to a VM: every function of its PCI slot (the GPU and its HDMI audio)
 * moved to vfio-pci, the modules QEMU needs loaded. A GPU already there is left as is. Throws,
 * naming the device, when the IOMMU is off, when the GPU's IOMMU group holds a device of another
 * slot on a host driver, or when a process still uses the GPU; nothing but the GPU's own
 * functions is ever unbound. The binding outlives the VM: the GPU stays on vfio-pci.
 */
export async function bindGpusToVfio(
  gpus: string[],
  host: VfioHost = defaultVfioHost(),
): Promise<void> {
  for (const bdf of gpus) {
    await bindGpuToVfio(bdf, host);
  }
  if (gpus.length > 0) await ensureIommufd(host);
}

/** The real host: sysfs, modprobe, procfs and nvidia-smi. */
export function defaultVfioHost(): VfioHost {
  return {
    pciRoot: SYSFS_PCI_ROOT,
    iommufdDevice: IOMMUFD_DEVICE,
    loadModule: (name) => runToCompletion('modprobe', [name]),
    writeSysfs: writeSysfsWithTimeout,
    findHolders: findNvidiaHolders,
    releasePersistence: releaseNvidiaPersistence,
  };
}

async function bindGpuToVfio(bdf: string, host: VfioHost): Promise<void> {
  const functions = await functionsToBind(bdf, host.pciRoot);
  if (functions.length === 0) return;
  await ensureVfioDriver(host);
  await assertNotInUse(functions, host);
  for (const device of functions) {
    await bindDevice(device, host);
  }
}

/**
 * The devices of the GPU's IOMMU group not yet on vfio-pci, all of them functions of its own
 * slot. VFIO passes a device only when every device in its group is on vfio-pci, has no driver,
 * or is a bridge; a device of another slot on a host driver is the host's, and refused.
 */
async function functionsToBind(bdf: string, pciRoot: string): Promise<string[]> {
  const group = await readIommuGroup(bdf, pciRoot);
  const slot = bdf.slice(0, bdf.lastIndexOf('.'));
  const functions: string[] = [];
  for (const device of group) {
    const driver = await readDriver(pciRoot, device);
    if (driver === VFIO_DRIVER || (await isBridge(pciRoot, device))) continue;
    if (device.startsWith(`${slot}.`)) {
      functions.push(device);
    } else if (driver !== undefined) {
      throw new Error(
        `GPU ${bdf} shares its IOMMU group with ${device} (driver ${driver}), which a VM cannot ` +
          'take from the host: pass another GPU with --gpu',
      );
    }
  }
  return functions.sort();
}

async function readIommuGroup(bdf: string, pciRoot: string): Promise<string[]> {
  try {
    return await fs.readdir(path.join(pciRoot, 'devices', bdf, 'iommu_group', 'devices'));
  } catch {
    throw new Error(
      `GPU ${bdf} has no IOMMU group: turn the IOMMU on (intel_iommu=on or amd_iommu=on ` +
        'on the kernel command line) and reboot',
    );
  }
}

/** Loads vfio-pci when its driver is not there yet. */
async function ensureVfioDriver(host: VfioHost): Promise<void> {
  if (await pathExists(path.join(host.pciRoot, 'drivers', VFIO_DRIVER))) return;
  await loadModule(host, 'vfio-pci');
}

/** Loads iommufd when its device is not there yet: QEMU's passthrough opens it. */
async function ensureIommufd(host: VfioHost): Promise<void> {
  if (await pathExists(host.iommufdDevice)) return;
  await loadModule(host, 'iommufd');
}

async function loadModule(host: VfioHost, name: string): Promise<void> {
  try {
    await host.loadModule(name);
  } catch (error) {
    throw new Error(`Failed to load the ${name} kernel module: ${describeError(error).message}`);
  }
}

/**
 * Refuses a GPU a process still uses (a display server, a container, a CUDA program): taking
 * it from the nvidia driver would block until they let go. The persistence daemon, which holds
 * every GPU, is asked to let go of it first.
 */
async function assertNotInUse(functions: string[], host: VfioHost): Promise<void> {
  for (const device of functions) {
    if ((await readDriver(host.pciRoot, device)) !== NVIDIA_DRIVER) continue;
    await host.releasePersistence(device);
    const holders = await host.findHolders(device);
    if (holders.length > 0) {
      throw new Error(
        `GPU ${device} is in use by ${holders.join(', ')}: stop them, or pass another GPU ` +
          'with --gpu',
      );
    }
  }
}

/**
 * Moves one device to vfio-pci: the override makes vfio-pci the only driver that may take it
 * (now and at any later probe), the unbind frees it from its driver, the probe binds it.
 */
async function bindDevice(device: string, host: VfioHost): Promise<void> {
  const deviceDir = path.join(host.pciRoot, 'devices', device);
  await host.writeSysfs(path.join(deviceDir, 'driver_override'), VFIO_DRIVER);
  if ((await readDriver(host.pciRoot, device)) !== undefined) {
    await host.writeSysfs(path.join(deviceDir, 'driver', 'unbind'), device);
  }
  await host.writeSysfs(path.join(host.pciRoot, 'drivers_probe'), device);
  const driver = await readDriver(host.pciRoot, device);
  if (driver !== VFIO_DRIVER) {
    throw new Error(`Failed to bind ${device} to vfio-pci: its driver is ${driver ?? 'none'}`);
  }
}

/** The name of the driver a device is bound to; undefined when it has none. */
async function readDriver(pciRoot: string, device: string): Promise<string | undefined> {
  try {
    return path.basename(await fs.readlink(path.join(pciRoot, 'devices', device, 'driver')));
  } catch {
    return undefined;
  }
}

async function isBridge(pciRoot: string, device: string): Promise<boolean> {
  try {
    const cls = await fs.readFile(path.join(pciRoot, 'devices', device, 'class'), 'utf8');
    return cls.trim().startsWith(BRIDGE_CLASS_PREFIX);
  } catch {
    return false;
  }
}

/**
 * A sysfs write in a child process, given up on after SYSFS_WRITE_TIMEOUT_MS: a driver's
 * unbind can block for as long as its device is held, which must not hang the node.
 */
function writeSysfsWithTimeout(file: string, value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const seconds = SYSFS_WRITE_TIMEOUT_MS / 1000;
      reject(new Error(`Writing ${value} to ${file} did not finish in ${seconds}s: is it held?`));
    }, SYSFS_WRITE_TIMEOUT_MS);
    const child = execFile('sh', ['-c', 'printf "%s" "$1" > "$2"', 'sh', value, file], (error) => {
      clearTimeout(timer);
      if (error) reject(new Error(`Failed to write ${value} to ${file}: ${error.message}`));
      else resolve();
    });
    child.unref();
  });
}
