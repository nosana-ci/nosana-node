import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

/** Where sysfs lists PCI devices and their drivers. */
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

/** A host NVIDIA GPU keyed by its NVIDIA device index. */
export interface HostGpu {
  /**
   * NVIDIA device index: the `--gpu <index>` the operator passes, the same the container path
   * uses. From `nvidia-smi`; PCI-bus order only where the driver is not there to ask.
   */
  index: number;
  /** PCI domain:bus:device.function in sysfs form, e.g. `0000:07:00.0`. */
  bdf: string;
  /** Whether the GPU is bound to vfio-pci, i.e. can be passed through to a VM. */
  isVfioBound: boolean;
}

/** Runs `nvidia-smi` and answers its CSV output, or undefined when it cannot run. */
export type NvidiaSmiRunner = () => string | undefined;

/** Where detectHostGpus and resolveGpuSelection look; both overridable for tests. */
export interface DetectHostGpusOptions {
  /** The sysfs PCI root; `/sys/bus/pci` by default. */
  root?: string;
  /** Runs `nvidia-smi`; the real one by default. */
  nvidiaSmi?: NvidiaSmiRunner;
}

/** A GPU's NVIDIA index and its PCI address, as `nvidia-smi` maps them. */
interface NvidiaGpuAddress {
  /** NVIDIA device index. */
  index: number;
  /** PCI address in sysfs form. */
  bdf: string;
}

/**
 * The host's NVIDIA GPUs by NVIDIA index: the bridge between the container path (which selects
 * GPUs by index) and the VM path (which passes a BDF to vfio), so `--gpu <index>` is the same
 * card either way. Index to BDF is the driver's own mapping from `nvidia-smi`; without it (no
 * driver, every GPU on vfio-pci) it is PCI-bus order. The vfio binding comes from sysfs, since
 * `nvidia-smi` cannot see a vfio-bound GPU.
 */
export function detectHostGpus(options: DetectHostGpusOptions = {}): HostGpu[] {
  const { root = SYSFS_PCI_ROOT, nvidiaSmi = runNvidiaSmi } = options;
  const vfioBound = readVfioBound(root);
  const describeGpu = ({ index, bdf }: NvidiaGpuAddress): HostGpu => ({
    index,
    bdf,
    isVfioBound: vfioBound.has(bdf),
  });

  const fromNvidiaSmi = parseNvidiaSmi(nvidiaSmi());
  if (fromNvidiaSmi.length > 0) return fromNvidiaSmi.map(describeGpu);
  return scanNvidiaGpus(root).map((bdf, index) => describeGpu({ index, bdf }));
}

/**
 * The vfio-pci BDFs a `--gpu` selection passes through. `'all'` (or none) is every NVIDIA GPU
 * bound to vfio-pci, read from sysfs: `nvidia-smi` lists only the GPUs on its driver, so on a
 * host that keeps some for itself it would miss exactly the passthrough ones. Otherwise each
 * comma-separated entry is an NVIDIA index, resolved to that GPU's BDF, or a PCI address, used
 * as is; an entry that names no GPU, or one not bound to vfio-pci, throws naming it: a GPU the
 * operator asked for is never silently left out.
 */
export function resolveGpuSelection(
  gpuSelection: string | undefined,
  options: DetectHostGpusOptions = {},
): string[] {
  const { root = SYSFS_PCI_ROOT } = options;
  const vfioBound = readVfioBound(root);
  if (gpuSelection === undefined || gpuSelection === 'all') {
    return [...vfioBound].filter((bdf) => isNvidiaGpu(root, bdf)).sort();
  }
  const hostGpus = detectHostGpus(options);
  return splitGpuSelection(gpuSelection).map((entry) =>
    resolveGpuEntry(entry, hostGpus, vfioBound),
  );
}

/**
 * Whether a `--gpu` selection names a GPU by PCI address: only a `--vm` node can, as the
 * container runtime selects GPUs by index.
 */
export function hasPciAddress(gpuSelection: string | undefined): boolean {
  if (gpuSelection === undefined) return false;
  return splitGpuSelection(gpuSelection).some((entry) => PCI_BUS_ID_RE.test(entry));
}

/** The BDFs bound to vfio-pci; none when the driver is not loaded. */
function readVfioBound(root: string): Set<string> {
  try {
    return new Set(readdirSync(`${root}/drivers/vfio-pci`).filter((entry) => BDF_RE.test(entry)));
  } catch {
    return new Set();
  }
}

function runNvidiaSmi(): string | undefined {
  try {
    return execFileSync('nvidia-smi', ['--query-gpu=index,pci.bus_id', '--format=csv,noheader'], {
      encoding: 'utf8',
    });
  } catch {
    // No driver or no tool: the caller scans PCI instead.
    return undefined;
  }
}

/** `nvidia-smi`'s `index, pci.bus_id` CSV as index-ordered GPU addresses. */
function parseNvidiaSmi(output: string | undefined): NvidiaGpuAddress[] {
  if (!output) return [];
  return output
    .split('\n')
    .filter((line) => line.trim())
    .flatMap(parseNvidiaSmiLine)
    .sort((a, b) => a.index - b.index);
}

function parseNvidiaSmiLine(line: string): NvidiaGpuAddress[] {
  const [indexText, busId] = line.split(',').map((field) => field.trim());
  const index = Number(indexText);
  const bdf = busId ? normalizePciBdf(busId) : undefined;
  return Number.isInteger(index) && bdf ? [{ index, bdf }] : [];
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

/** The BDF one `--gpu` entry names, when that GPU is bound to vfio-pci; else it throws. */
function resolveGpuEntry(entry: string, hostGpus: HostGpu[], vfioBound: Set<string>): string {
  const bdf = GPU_INDEX_RE.test(entry)
    ? hostGpus.find((gpu) => gpu.index === Number(entry))?.bdf
    : normalizePciBdf(entry);
  if (bdf === undefined) {
    throw new Error(`--gpu ${entry} names no GPU on this host`);
  }
  if (!vfioBound.has(bdf)) {
    throw new Error(
      `--gpu ${entry}: GPU ${bdf} is not bound to vfio-pci; bind it to vfio-pci to pass it to a VM`,
    );
  }
  return bdf;
}

function readPciAttribute(root: string, bdf: string, attribute: string): string {
  return readFileSync(`${root}/devices/${bdf}/${attribute}`, 'utf8').trim();
}
