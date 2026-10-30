import { readdirSync, readFileSync } from 'node:fs';

/** Where sysfs lists PCI devices. */
const SYSFS_PCI_ROOT = '/sys/bus/pci';
/** A PCI domain:bus:device.function address in sysfs form, e.g. `0000:01:00.0`. */
const BDF_RE = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$/i;
/** A PCI bus id with a domain of up to 8 digits, as `nvidia-smi` writes it. */
const PCI_BUS_ID_RE = /^([0-9a-f]{1,8}):([0-9a-f]{2}):([0-9a-f]{2})\.([0-9a-f])$/i;
/** A `--gpu` entry that is an NVIDIA device index. */
const GPU_INDEX_RE = /^\d+$/;
/** PCI vendor id of NVIDIA, whose GPUs both the container and the VM paths target. */
const NVIDIA_VENDOR_ID = '0x10de';
/** PCI class prefix of display and 3D controllers: a GPU, not its HDMI audio function. */
const DISPLAY_CLASS_PREFIX = '0x03';

/** Where resolveGpuSelection looks; overridable for tests. */
export interface GpuSelectionOptions {
  /** The sysfs PCI root; `/sys/bus/pci` by default. */
  root?: string;
}

/**
 * The BDFs of the GPUs a `--gpu` selection passes through, whatever driver they are on now:
 * each VM's boot moves its GPUs to vfio-pci. `'all'` (or none) is every NVIDIA GPU on the host.
 * Otherwise each comma-separated entry is an NVIDIA index or a PCI address. An index counts the
 * host's NVIDIA GPUs in PCI-bus order, the order `nvidia-smi` numbers them in while they are
 * on its driver; it is read from sysfs, which lists a GPU on any driver, so an index names the
 * same GPU after its move to vfio-pci. An entry that names no NVIDIA GPU throws, naming it.
 */
export function resolveGpuSelection(
  gpuSelection: string | undefined,
  options: GpuSelectionOptions = {},
): string[] {
  const { root = SYSFS_PCI_ROOT } = options;
  const hostGpus = scanNvidiaGpus(root);
  if (gpuSelection === undefined || gpuSelection === 'all') return hostGpus;
  return splitGpuSelection(gpuSelection).map((entry) => resolveGpuEntry(entry, hostGpus));
}

/**
 * Whether a `--gpu` selection names a GPU by PCI address: only a `--vm` node can, as the
 * container runtime selects GPUs by index.
 */
export function hasPciAddress(gpuSelection: string | undefined): boolean {
  if (gpuSelection === undefined) return false;
  return splitGpuSelection(gpuSelection).some((entry) => PCI_BUS_ID_RE.test(entry));
}

/** The NVIDIA GPUs a sysfs scan finds, in PCI-bus (BDF) order. */
function scanNvidiaGpus(root: string): string[] {
  let devices: string[];
  try {
    devices = readdirSync(`${root}/devices`);
  } catch {
    return [];
  }
  return devices.filter((bdf) => BDF_RE.test(bdf) && isNvidiaGpu(root, bdf)).sort();
}

function isNvidiaGpu(root: string, bdf: string): boolean {
  try {
    if (readPciAttribute(root, bdf, 'vendor').toLowerCase() !== NVIDIA_VENDOR_ID) return false;
    return readPciAttribute(root, bdf, 'class').startsWith(DISPLAY_CLASS_PREFIX);
  } catch {
    return false;
  }
}

/** The trimmed entries of a comma-separated `--gpu` selection. */
function splitGpuSelection(gpuSelection: string): string[] {
  return gpuSelection.split(',').map((entry) => entry.trim());
}

/** The BDF of the host GPU one `--gpu` entry names; else it throws. */
function resolveGpuEntry(entry: string, hostGpus: string[]): string {
  const bdf = GPU_INDEX_RE.test(entry) ? hostGpus[Number(entry)] : normalizePciBdf(entry);
  if (bdf === undefined || !hostGpus.includes(bdf)) {
    throw new Error(`--gpu ${entry} names no NVIDIA GPU on this host`);
  }
  return bdf;
}

/**
 * A PCI bus id in sysfs form: `nvidia-smi` writes an 8-digit domain (`00000000:07:00.0`), sysfs
 * 4 (`0000:07:00.0`). Undefined when it is not a bus id.
 */
function normalizePciBdf(busId: string): string | undefined {
  const match = PCI_BUS_ID_RE.exec(busId.trim());
  if (!match) return undefined;
  const [, domain, bus, device, fn] = match;
  return `${domain.padStart(4, '0').slice(-4)}:${bus}:${device}.${fn}`.toLowerCase();
}

function readPciAttribute(root: string, bdf: string, attribute: string): string {
  return readFileSync(`${root}/devices/${bdf}/${attribute}`, 'utf8').trim();
}
