import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

/** Where sysfs lists PCI devices and their drivers. */
const SYSFS_PCI_ROOT = '/sys/bus/pci';
/** A PCI domain:bus:device.function address in sysfs form, e.g. `0000:01:00.0`. */
const BDF_RE = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$/i;
/** A PCI bus id with a domain of up to 8 digits, as `nvidia-smi` writes it. */
const PCI_BUS_ID_RE = /^([0-9a-f]{1,8}):([0-9a-f]{2}):([0-9a-f]{2})\.([0-9a-f])$/i;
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
  /** NUMA node the GPU sits on; undefined on a single-node host (sysfs -1). */
  numaNode?: number;
  /** Whether the GPU is bound to vfio-pci, i.e. can be passed through to a VM. */
  isVfioBound: boolean;
}

/** Runs `nvidia-smi` and answers its CSV output, or undefined when it cannot run. */
export type NvidiaSmiRunner = () => string | undefined;

/** Where detectHostGpus looks; both overridable for tests. */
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
 * driver, every GPU on vfio-pci) it is PCI-bus order. The vfio binding and NUMA node come from
 * sysfs, since `nvidia-smi` cannot see a vfio-bound GPU.
 */
export function detectHostGpus(options: DetectHostGpusOptions = {}): HostGpu[] {
  const { root = SYSFS_PCI_ROOT, nvidiaSmi = runNvidiaSmi } = options;
  const vfioBound = readVfioBound(root);
  const describeGpu = ({ index, bdf }: NvidiaGpuAddress): HostGpu => ({
    index,
    bdf,
    numaNode: readPciNumaNode(bdf, root),
    isVfioBound: vfioBound.has(bdf),
  });

  const fromNvidiaSmi = parseNvidiaSmi(nvidiaSmi());
  if (fromNvidiaSmi.length > 0) return fromNvidiaSmi.map(describeGpu);
  return scanNvidiaGpus(root).map((bdf, index) => describeGpu({ index, bdf }));
}

/**
 * The vfio-pci BDFs a `--gpu` selection passes through. `'all'` (or none) is every vfio-bound
 * GPU; an index list (`'0,2'`) is those GPUs, skipping with a warning any there is not, or
 * that is not bound to vfio-pci.
 */
export function resolveGpuPassthrough(
  gpuSelection: string | undefined,
  hostGpus: HostGpu[],
): string[] {
  if (gpuSelection === undefined || gpuSelection === 'all') {
    return hostGpus.filter((gpu) => gpu.isVfioBound).map((gpu) => gpu.bdf);
  }
  return parseGpuIndices(gpuSelection).flatMap((index) => {
    const bdf = passthroughBdf(index, hostGpus);
    return bdf === undefined ? [] : [bdf];
  });
}

/**
 * The NUMA node a PCI device is on, from sysfs; undefined on a single-node host (-1) or one
 * that does not say.
 */
export function readPciNumaNode(bdf: string, root = SYSFS_PCI_ROOT): number | undefined {
  try {
    const node = Number(readPciAttribute(root, bdf, 'numa_node'));
    return Number.isInteger(node) && node >= 0 ? node : undefined;
  } catch {
    return undefined;
  }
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

/** The GPU at `index`'s BDF when it can be passed through; else a warning and undefined. */
function passthroughBdf(index: number, hostGpus: HostGpu[]): string | undefined {
  const gpu = hostGpus[index];
  if (!gpu) {
    console.warn(`VM passthrough: no GPU at index ${index}; skipping`);
    return undefined;
  }
  if (!gpu.isVfioBound) {
    console.warn(`VM passthrough: GPU ${index} (${gpu.bdf}) is not bound to vfio-pci; skipping`);
    return undefined;
  }
  return gpu.bdf;
}

/** The integer indices of a comma-separated `--gpu` list; anything else is skipped. */
function parseGpuIndices(gpuSelection: string): number[] {
  return gpuSelection
    .split(',')
    .map((token) => Number(token.trim()))
    .filter((index) => Number.isInteger(index));
}

function readPciAttribute(root: string, bdf: string, attribute: string): string {
  return readFileSync(`${root}/devices/${bdf}/${attribute}`, 'utf8').trim();
}
