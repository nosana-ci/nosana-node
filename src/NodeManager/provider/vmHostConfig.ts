import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseMemoryToMiB,
  type VmResourceCapacity,
} from '@nosana/vm-orchestrator';

export interface VmHostConfig {
  /** GPUs available for VFIO passthrough (host PCI addresses). */
  vfioGpus: string[];
  /**
   * OVMF/UEFI firmware path, when one is present on the host. A GPU VM boots
   * this (as `-bios`) — SeaBIOS (the q35 default) can't place several large
   * 64-bit GPU BARs. Undefined ⇒ no OVMF found (falls back to the default
   * firmware).
   */
  uefiBios?: string;
  /**
   * Where VM work dirs (overlays), the image cache and the like live, from
   * `VM_WORK_ROOT` (default: the OS tmpdir). Never a tmpfs: an overlay grows
   * with the guest's writes and would eat the host's RAM.
   */
  workRoot: string;
  /**
   * The node's vCPU/memory budget — the default for an unsized job and the
   * ceiling for an explicit one (see {@link detectVmCapacity}).
   */
  resources: VmResourceCapacity;
  /**
   * MiB to keep free on the VM work filesystem when auto-sizing an unsized job's
   * disk, from `VM_HOST_RESERVE_DISK`; undefined ⇒ the hypervisor's default
   * (max(10 GiB, 10% of the filesystem)). Ignored when an explicit node disk
   * budget ({@link diskCapacityMiB}) is set. The disk itself is sized at boot by
   * the hypervisor, which is where the work filesystem is known.
   */
  diskReserveMiB?: number;
  /**
   * The node's disk budget (MiB), from `VM_NODE_DISK`; undefined ⇒ no budget
   * (an unsized disk grows to fill the work filesystem). When set, it is both
   * the default for an unsized disk and the ceiling for an explicit one — so
   * several nodes can split one disk and no job (or BYO image) can exceed its
   * slice.
   */
  diskCapacityMiB?: number;
  /**
   * NUMA node each passthrough GPU lives on (host PCI BDF → node), read from
   * sysfs. The hypervisor pins a GPU VM's cores+memory to its GPU's node so
   * passthrough is NUMA-local. Absent entries (single-node hosts, `numa_node` -1)
   * mean "no pinning".
   */
  vfioGpuNuma: Record<string, number>;
  /**
   * Explicit NUMA node to pin every VM to, from `VM_NUMA_NODE`; overrides the
   * GPU-derived node. For partitioning a multi-socket host by hand, or pinning
   * GPU-less VMs. Undefined ⇒ pin from the GPU (or not at all).
   */
  numaNode?: number;
  /**
   * Power cap in watts for each passed-through GPU, from `--gpu-power-limit` /
   * `VM_GPU_POWER_LIMIT`. Applied inside the guest (the host can't reach a
   * vfio-bound card); undefined ⇒ the cards keep their default limit.
   */
  gpuPowerLimitWatts?: number;
}

/**
 * Per-node hardware limits from the CLI (`nosana node start --cores 6 --ram 32
 * --disk 800 --gpu 0`). Each is optional; a missing flag falls back to the env
 * var and then to host auto-detection. `ram`/`disk` are in GiB.
 */
export interface VmNodeOptions {
  /** vCPU budget for this node's VMs. */
  cores?: number;
  /** Memory budget in GiB. */
  ram?: number;
  /** Disk budget in GiB. */
  disk?: number;
  /** GPU selection — NVIDIA indices (`'0,1'`) or `'all'`; from `--gpu`. */
  gpu?: string;
  /** Power cap in watts for each GPU this node's VMs use. */
  gpuPowerLimit?: number;
}

/** Logical CPUs reserved for the host when auto-detecting node capacity. */
const DEFAULT_RESERVE_CPUS = 1;
/** Memory (MiB) reserved for the host: at least this, or 10% of total. */
const MIN_RESERVE_MEMORY_MIB = 2048;
const RESERVE_MEMORY_FRACTION = 0.1;

/**
 * The node's vCPU/memory budget: what one node instance may give its VMs. Used
 * as the default for an unsized job and the ceiling for an explicit one.
 *
 * An operator can pin the budget explicitly so several nodes share one host
 * (`nosana node start --cores 8 --ram 32`, or the `VM_NODE_*` env vars);
 * otherwise it is the host's total minus a buffer kept for the host. Precedence
 * is **CLI flag > env var > auto-detect**:
 *
 * - CPUs: `--cores` / `VM_NODE_CPUS` if set, else all logical CPUs minus
 *   {@link DEFAULT_RESERVE_CPUS} (override the reserve with `VM_HOST_RESERVE_CPUS`),
 *   floored at 1.
 * - Memory: `--ram` (GiB) / `VM_NODE_MEMORY` if set, else total RAM minus
 *   `max(MIN_RESERVE_MEMORY_MIB, 10% of total)` (override with
 *   `VM_HOST_RESERVE_MEMORY`), floored at 512 MiB.
 *
 * An explicit budget is used as-is — no host reserve is subtracted, since the
 * operator already carved the host into per-node slices.
 *
 * Auto-detection reads the host via {@link os}, so a node in a cgroup-limited
 * container may see the machine's totals rather than its share; pin the budget
 * on such hosts.
 */
export function detectVmCapacity(opts: VmNodeOptions = {}): VmResourceCapacity {
  const explicitCpus =
    opts.cores && opts.cores > 0
      ? Math.floor(opts.cores)
      : positiveInt(process.env.VM_NODE_CPUS);
  let vcpus: number;
  if (explicitCpus !== undefined) {
    vcpus = explicitCpus;
  } else {
    const totalCpus = os.cpus().length || 1;
    const reserveCpus =
      nonNegativeInt(process.env.VM_HOST_RESERVE_CPUS) ?? DEFAULT_RESERVE_CPUS;
    vcpus = Math.max(1, totalCpus - reserveCpus);
  }

  let memoryMiB: number;
  if (opts.ram && opts.ram > 0) {
    memoryMiB = Math.floor(opts.ram * 1024);
  } else if (process.env.VM_NODE_MEMORY !== undefined) {
    memoryMiB = parseMemoryToMiB(process.env.VM_NODE_MEMORY);
  } else {
    const totalMiB = Math.floor(os.totalmem() / (1024 * 1024));
    const reserveMiB =
      process.env.VM_HOST_RESERVE_MEMORY !== undefined
        ? parseMemoryToMiB(process.env.VM_HOST_RESERVE_MEMORY)
        : Math.max(
            MIN_RESERVE_MEMORY_MIB,
            Math.floor(totalMiB * RESERVE_MEMORY_FRACTION),
          );
    memoryMiB = Math.max(512, totalMiB - reserveMiB);
  }

  return { vcpus, memoryMiB };
}

/** Parse a non-negative integer env value, or undefined if absent/invalid. */
function nonNegativeInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/** Parse a positive integer env value (>= 1), or undefined if absent/invalid. */
function positiveInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

/** A PCI domain:bus:device.function address, e.g. `0000:01:00.0`. */
const BDF_RE = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$/i;

/**
 * Auto-detect GPUs available for VFIO passthrough by reading sysfs: PCI devices
 * bound to the `vfio-pci` driver whose class is a display/3D controller
 * (base class 0x03). Binding a GPU to vfio-pci is a deliberate host action
 * (kernel cmdline or modprobe), so the bound set is exactly what is safe to hand
 * to guests — a GPU still on `nvidia`/`nouveau` is in use by the host and is
 * intentionally skipped.
 *
 * Reads sysfs directly rather than shelling out to `lspci`, and returns `[]`
 * on non-Linux hosts or when the vfio-pci driver is not loaded (the directory
 * is absent), so callers degrade to "no passthrough" instead of throwing.
 *
 * @param root sysfs PCI root, overridable for tests; defaults to `/sys/bus/pci`.
 */
export function detectVfioGpus(root = '/sys/bus/pci'): string[] {
  let entries: string[];
  try {
    entries = readdirSync(`${root}/drivers/vfio-pci`);
  } catch {
    return [];
  }

  return entries
    .filter((entry) => BDF_RE.test(entry))
    .filter((bdf) => isDisplayController(root, bdf));
}

/** True when the PCI device's base class is 0x03 (a display/3D controller). */
function isDisplayController(root: string, bdf: string): boolean {
  try {
    const cls = readFileSync(`${root}/devices/${bdf}/class`, 'utf8').trim();
    return cls.startsWith('0x03');
  } catch {
    return false;
  }
}

/**
 * The NUMA node a PCI device lives on, from `/sys/.../numa_node`, or undefined
 * when the host is single-node / does not report one (sysfs returns -1). Used to
 * pin a GPU VM to its GPU's socket for NUMA-local passthrough.
 *
 * @param root sysfs PCI root, overridable for tests; defaults to `/sys/bus/pci`.
 */
export function readPciNumaNode(
  bdf: string,
  root = '/sys/bus/pci',
): number | undefined {
  try {
    const node = Number(
      readFileSync(`${root}/devices/${bdf}/numa_node`, 'utf8').trim(),
    );
    return Number.isInteger(node) && node >= 0 ? node : undefined;
  } catch {
    return undefined;
  }
}

/** PCI vendor id for NVIDIA — the GPUs both the container and VM paths target. */
const NVIDIA_VENDOR = '0x10de';

/** A host NVIDIA GPU keyed by its NVIDIA device index. */
export interface HostGpu {
  /**
   * NVIDIA device index — the `--gpu <index>` the user passes, and the same index
   * the container path uses. Read straight from `nvidia-smi` so it is authoritative
   * (no CUDA_DEVICE_ORDER guesswork); falls back to PCI-bus order only when the
   * NVIDIA driver isn't present to ask (e.g. the GPU is already on vfio-pci).
   */
  index: number;
  /** PCI domain:bus:device.function, e.g. `0000:07:00.0` (sysfs form). */
  bdf: string;
  /** NUMA node the GPU sits on, or undefined (single-node / -1). */
  numaNode?: number;
  /** Whether the GPU is bound to vfio-pci — i.e. available for VM passthrough. */
  vfio: boolean;
}

/** Runs `nvidia-smi` and returns its CSV stdout, or undefined if unavailable. */
export type NvidiaSmiRunner = () => string | undefined;

function defaultNvidiaSmi(): string | undefined {
  try {
    return execFileSync(
      'nvidia-smi',
      ['--query-gpu=index,pci.bus_id', '--format=csv,noheader'],
      { encoding: 'utf8' },
    );
  } catch {
    return undefined; // no driver / tool — caller falls back to a PCI scan
  }
}

/**
 * Enumerate the host's NVIDIA GPUs, keyed by NVIDIA device index. This is the
 * bridge between the container world (selects GPUs by NVIDIA index) and the VM
 * world (passes a PCI BDF to vfio): `--gpu <index>` resolves to `bdf` here, the
 * same physical card either way.
 *
 * Index↔BDF comes from `nvidia-smi --query-gpu=index,pci.bus_id` — the driver's
 * own mapping, so it matches the container side exactly. If `nvidia-smi` returns
 * nothing (no driver, or every GPU already bound to vfio-pci), it falls back to a
 * PCI-bus-order sysfs scan. The vfio-bound flag and NUMA node are always read
 * from sysfs, since `nvidia-smi` can't see a vfio-bound GPU.
 *
 * @param opts.root sysfs PCI root (tests); @param opts.nvidiaSmi runner (tests).
 */
export function detectHostGpus(
  opts: { root?: string; nvidiaSmi?: NvidiaSmiRunner } = {},
): HostGpu[] {
  const root = opts.root ?? '/sys/bus/pci';
  const runNvidiaSmi = opts.nvidiaSmi ?? defaultNvidiaSmi;

  let vfioEntries: string[] = [];
  try {
    vfioEntries = readdirSync(`${root}/drivers/vfio-pci`);
  } catch {
    // vfio-pci driver not loaded — no GPU is passthrough-bound.
  }
  const vfioBound = new Set(vfioEntries.filter((e) => BDF_RE.test(e)));
  const enrich = (index: number, bdf: string): HostGpu => ({
    index,
    bdf,
    numaNode: readPciNumaNode(bdf, root),
    vfio: vfioBound.has(bdf),
  });

  const fromSmi = parseNvidiaSmi(runNvidiaSmi());
  if (fromSmi.length > 0) {
    return fromSmi.map(({ index, bdf }) => enrich(index, bdf));
  }

  // Fallback: NVIDIA GPUs in PCI-bus order (driver absent / all on vfio).
  return pciScanNvidiaGpus(root).map((bdf, index) => enrich(index, bdf));
}

/** Parse `nvidia-smi` CSV (`index, pci.bus_id`) into index→BDF pairs. */
function parseNvidiaSmi(
  output: string | undefined,
): Array<{ index: number; bdf: string }> {
  if (!output) return [];
  const gpus: Array<{ index: number; bdf: string }> = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const [indexRaw, bdfRaw] = line.split(',').map((s) => s.trim());
    const index = Number(indexRaw);
    const bdf = bdfRaw ? normalizePciBdf(bdfRaw) : undefined;
    if (Number.isInteger(index) && bdf) gpus.push({ index, bdf });
  }
  return gpus.sort((a, b) => a.index - b.index);
}

/**
 * Normalise a PCI bus id to sysfs form. `nvidia-smi` reports an 8-digit domain
 * (`00000000:07:00.0`); sysfs uses 4 (`0000:07:00.0`). Returns undefined if it
 * doesn't look like a BDF.
 */
function normalizePciBdf(raw: string): string | undefined {
  const m = /^([0-9a-f]{1,8}):([0-9a-f]{2}):([0-9a-f]{2})\.([0-9a-f])$/i.exec(
    raw.trim(),
  );
  if (!m) return undefined;
  const domain = m[1].padStart(4, '0').slice(-4);
  return `${domain}:${m[2]}:${m[3]}.${m[4]}`.toLowerCase();
}

/** NVIDIA display/3D controllers from a PCI sysfs scan, in PCI-bus (BDF) order. */
function pciScanNvidiaGpus(root: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(`${root}/devices`);
  } catch {
    return [];
  }
  return entries.filter((bdf) => BDF_RE.test(bdf) && isNvidiaGpu(root, bdf)).sort();
}

/** True when the PCI device is an NVIDIA display/3D controller (a GPU). */
function isNvidiaGpu(root: string, bdf: string): boolean {
  try {
    const vendor = readFileSync(`${root}/devices/${bdf}/vendor`, 'utf8')
      .trim()
      .toLowerCase();
    if (vendor !== NVIDIA_VENDOR) return false;
    const cls = readFileSync(`${root}/devices/${bdf}/class`, 'utf8').trim();
    return cls.startsWith('0x03');
  } catch {
    return false;
  }
}

/**
 * Resolve a `--gpu` selection to the vfio-pci BDFs this node passes through to
 * its VMs. `'all'` (or undefined) ⇒ every vfio-bound GPU; an index list (`'0,2'`,
 * the same NVIDIA indices the container path uses) ⇒ those GPUs, skipping any
 * that aren't bound to vfio-pci (with a warning) since only vfio-bound GPUs can
 * be passed through.
 */
export function resolveGpuPassthrough(
  gpuSelection: string | undefined,
  hostGpus: HostGpu[],
): string[] {
  if (gpuSelection === undefined || gpuSelection === 'all') {
    return hostGpus.filter((g) => g.vfio).map((g) => g.bdf);
  }

  const bdfs: string[] = [];
  for (const token of gpuSelection.split(',')) {
    const index = Number(token.trim());
    if (!Number.isInteger(index)) continue;
    const gpu = hostGpus[index];
    if (!gpu) {
      console.warn(`VM passthrough: no GPU at index ${index}; skipping`);
      continue;
    }
    if (!gpu.vfio) {
      console.warn(
        `VM passthrough: GPU ${index} (${gpu.bdf}) is not bound to vfio-pci; skipping`,
      );
      continue;
    }
    bdfs.push(gpu.bdf);
  }
  return bdfs;
}

/** Well-known monolithic OVMF firmware locations, in priority order. A GPU VM
 * boots a single `-bios OVMF.fd` (not the split CODE/VARS pflash pair). */
const OVMF_CANDIDATES = [
  '/usr/share/ovmf/OVMF.fd',
  '/usr/share/OVMF/OVMF.fd',
  '/usr/share/qemu/OVMF.fd',
  '/usr/share/edk2/ovmf/OVMF.fd',
];

/**
 * Locate the OVMF firmware (`-bios`) among {@link OVMF_CANDIDATES}, or
 * undefined if none is present.
 *
 * @param candidates overridable for tests; defaults to the well-known locations.
 */
export function discoverUefiBios(
  candidates: string[] = OVMF_CANDIDATES,
): string | undefined {
  return candidates.find((firmware) => existsSync(firmware));
}

/**
 * Refuse a VM work root on a tmpfs: overlays grow with the guest's writes, so
 * on a tmpfs they would eat the host's RAM. Reads the mount table
 * (`/proc/mounts`) for the mount holding `dir` (the longest mount point that
 * contains it). Linux only; elsewhere, or with no readable mount table, it
 * checks nothing.
 *
 * @param mountsPath overridable for tests.
 */
export function assertNotTmpfs(
  dir: string,
  mountsPath = '/proc/mounts',
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'linux') return;
  let mounts: string;
  try {
    mounts = readFileSync(mountsPath, 'utf8');
  } catch {
    return;
  }
  let target = path.resolve(dir);
  try {
    target = realpathSync(target);
  } catch {
    // not created yet: judge the path as given
  }
  let best: { mountPoint: string; fsType: string } | undefined;
  for (const line of mounts.split('\n')) {
    const [, rawMountPoint, fsType] = line.split(' ');
    if (!rawMountPoint || !fsType) continue;
    // /proc/mounts octal-escapes spaces and the like (`\040`).
    const mountPoint = rawMountPoint.replace(/\\([0-7]{3})/g, (_, octal) =>
      String.fromCharCode(parseInt(octal, 8)),
    );
    const contains =
      mountPoint === '/' ||
      target === mountPoint ||
      target.startsWith(`${mountPoint}/`);
    // A later line for the same mount point over-mounts the earlier one.
    if (contains && (!best || mountPoint.length >= best.mountPoint.length)) {
      best = { mountPoint, fsType };
    }
  }
  if (best?.fsType === 'tmpfs') {
    throw new Error(
      `VM work root ${dir} is on a tmpfs (${best.mountPoint}); ` +
        'set VM_WORK_ROOT to a directory on disk',
    );
  }
}

/**
 * Read host-specific VM passthrough config from the environment. Kept in the
 * node (not the engine) since it is node host configuration; both composition
 * roots — the long-running node and the standalone `run` CLI — use it.
 *
 * - GPUs: the `--gpu` selection (NVIDIA indices, or `all`) is resolved to the
 *   vfio-pci BDFs this node passes through (see {@link resolveGpuPassthrough} +
 *   {@link detectHostGpus}). `VM_VFIO_GPUS` overrides with an explicit BDF list
 *   (or an empty string to disable passthrough).
 * - Resources: the node's vCPU/memory budget (default for unsized jobs, ceiling
 *   for explicit ones), from `--cores`/`--ram` (or `VM_NODE_*`) or host capacity
 *   minus a buffer (see {@link detectVmCapacity}). Disk follows the same idea:
 *   `--disk` / `VM_NODE_DISK` sets the per-node disk budget; without it an unsized
 *   disk grows to fill the work filesystem minus `VM_HOST_RESERVE_DISK`.
 * - GPU power: `--gpu-power-limit` / `VM_GPU_POWER_LIMIT` (watts) caps each
 *   passed-through GPU; the guest applies it, since the host can't reach a
 *   vfio-bound card.
 * - NUMA: each GPU's node is read from sysfs so the hypervisor pins a GPU VM to
 *   its GPU's socket. `VM_NUMA_NODE` overrides this (pin every VM to a node).
 * - Firmware: an OVMF found on the host ({@link discoverUefiBios}) for GPU VMs.
 * - Work root: `VM_WORK_ROOT`, default the OS tmpdir; a tmpfs is refused
 *   ({@link assertNotTmpfs}).
 *
 * @param opts per-node CLI limits (`--cores`/`--ram`/`--disk`/`--gpu`/
 *   `--gpu-power-limit`); each is
 *   optional and falls back to the env var then auto-detection.
 */
export function readVmHostConfig(opts: VmNodeOptions = {}): VmHostConfig {
  // GPU pool: VM_VFIO_GPUS is an explicit BDF override; otherwise resolve the
  // --gpu index selection (default 'all') against the host's NVIDIA GPUs.
  const override = process.env.VM_VFIO_GPUS;
  const vfioGpus =
    override !== undefined
      ? override
          .split(',')
          .map((bdf) => bdf.trim())
          .filter(Boolean)
      : resolveGpuPassthrough(opts.gpu, detectHostGpus());

  const workRoot = process.env.VM_WORK_ROOT || os.tmpdir();
  assertNotTmpfs(workRoot);

  const diskReserveMiB =
    process.env.VM_HOST_RESERVE_DISK !== undefined
      ? parseMemoryToMiB(process.env.VM_HOST_RESERVE_DISK)
      : undefined;
  const diskCapacityMiB =
    opts.disk && opts.disk > 0
      ? Math.floor(opts.disk * 1024)
      : process.env.VM_NODE_DISK !== undefined
        ? parseMemoryToMiB(process.env.VM_NODE_DISK)
        : undefined;

  // NUMA node per GPU in the pool, so the hypervisor can pin a GPU VM to its
  // GPU's socket. Computed for whatever BDFs are in the pool (resolved or the
  // VM_VFIO_GPUS override).
  const vfioGpuNuma: Record<string, number> = {};
  for (const bdf of vfioGpus) {
    const node = readPciNumaNode(bdf);
    if (node !== undefined) vfioGpuNuma[bdf] = node;
  }

  const numaNode = nonNegativeInt(process.env.VM_NUMA_NODE);

  return {
    vfioGpus,
    uefiBios: discoverUefiBios(),
    workRoot,
    resources: detectVmCapacity(opts),
    diskReserveMiB,
    diskCapacityMiB,
    vfioGpuNuma,
    numaNode,
    gpuPowerLimitWatts:
      opts.gpuPowerLimit && opts.gpuPowerLimit > 0
        ? opts.gpuPowerLimit
        : positiveInt(process.env.VM_GPU_POWER_LIMIT),
  };
}
