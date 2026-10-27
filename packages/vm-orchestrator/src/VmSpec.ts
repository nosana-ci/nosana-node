/**
 * What a VM is booted with: concrete vCPU count, memory/disk in MiB, defaults
 * applied. Built by {@link resolveVmSpec} from the node's configuration, so the
 * QEMU layers never re-parse loose input.
 */
export interface VmSpec {
  /** vCPU count (>= 1). */
  vcpus: number;
  /** Guest memory in MiB. */
  memoryMiB: number;
  /** Optional root-disk resize target in MiB; undefined leaves the image size. */
  diskMiB?: number;
  /** Whether the node's GPUs are passed through. */
  gpu: boolean;
  /** Guest ports forwarded to host ports, besides the job API's. */
  expose: number[];
}

/** Loose spec input: each field optional, sizes as MiB numbers or `"4G"`-style strings. */
export interface VmSpecOptions {
  vcpus?: number;
  memory?: number | string;
  disk?: number | string;
  gpu?: boolean;
  expose?: number[];
}

/**
 * The vCPU/memory a node makes available to a VM. The node derives this from its
 * capacity (host total minus a buffer, or an explicit per-node budget so several
 * nodes can split one host). It is applied two ways: as the **default** for a
 * spec that omits `vcpus`/`memory`, and as the **ceiling** for one that asks for
 * more.
 */
export interface VmResourceCapacity {
  /** vCPUs available — default for an unsized spec, ceiling for an explicit one. */
  vcpus: number;
  /** Memory (MiB) available — default for unsized, ceiling for explicit. */
  memoryMiB: number;
}

const MINIMAL_CAPACITY: VmResourceCapacity = { vcpus: 1, memoryMiB: 512 };

/**
 * Parse a memory/disk size into MiB. A bare number is already MiB; a string may
 * carry a binary unit suffix (`K`/`M`/`G`/`T`, optionally `i`/`B`), so "4G" →
 * 4096, "512M" → 512, "2048" → 2048. Throws on a non-positive or unparseable
 * value so a malformed spec fails loudly rather than booting a 0 MiB VM.
 */
export function parseMemoryToMiB(value: number | string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`invalid memory value: ${value}`);
    }
    return Math.round(value);
  }

  const match = /^\s*(\d+(?:\.\d+)?)\s*([kKmMgGtT])?(?:i?[bB])?\s*$/.exec(value);
  if (!match) {
    throw new Error(`invalid memory value: "${value}"`);
  }

  const amount = parseFloat(match[1]);
  if (amount <= 0) {
    throw new Error(`invalid memory value: "${value}"`);
  }

  const perUnitMiB: Record<string, number> = {
    k: 1 / 1024,
    m: 1,
    g: 1024,
    t: 1024 * 1024,
  };
  const unit = (match[2] ?? 'm').toLowerCase();

  return Math.round(amount * perUnitMiB[unit]);
}

/**
 * Normalise {@link VmSpecOptions} into a {@link VmSpec}, applying the node's
 * resource capacity: it fills `vcpus`/`memory` when omitted, and clamps them
 * when more is asked than the node has. Omitted capacity ⇒ a minimal VM and no
 * ceiling. Disk is sized by the hypervisor, which owns the work filesystem.
 */
export function resolveVmSpec(
  opts: VmSpecOptions = {},
  capacity?: VmResourceCapacity,
): VmSpec {
  const requestedVcpus =
    opts.vcpus && opts.vcpus > 0
      ? Math.floor(opts.vcpus)
      : (capacity?.vcpus ?? MINIMAL_CAPACITY.vcpus);
  const requestedMemoryMiB =
    opts.memory !== undefined
      ? parseMemoryToMiB(opts.memory)
      : (capacity?.memoryMiB ?? MINIMAL_CAPACITY.memoryMiB);

  return {
    vcpus: capacity ? Math.min(requestedVcpus, capacity.vcpus) : requestedVcpus,
    memoryMiB: capacity
      ? Math.min(requestedMemoryMiB, capacity.memoryMiB)
      : requestedMemoryMiB,
    diskMiB: opts.disk !== undefined ? parseMemoryToMiB(opts.disk) : undefined,
    gpu: opts.gpu ?? false,
    expose: [...new Set(opts.expose ?? [])],
  };
}
