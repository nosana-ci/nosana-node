/** MiB per unit of a size suffix. */
const MIB_PER_UNIT: Record<string, number> = {
  k: 1 / 1024,
  m: 1,
  g: 1024,
  t: 1024 * 1024,
};
/** A size: a number with an optional binary unit (`K`/`M`/`G`/`T`, optionally `i`/`B`). */
const SIZE_PATTERN = /^\s*(\d+(?:\.\d+)?)\s*([kKmMgGtT])?(?:i?[bB])?\s*$/;

/**
 * What a VM is booted with: the node builds it once at start and boots every job's VM from
 * it.
 */
export interface VmSpec {
  /** vCPU count (>= 1). */
  vcpus: number;
  /** Guest memory in MiB. */
  memoryMiB: number;
  /** Host PCI addresses (BDFs) of the GPUs passed through (VFIO); empty for none. */
  gpus: string[];
  /** The disk size in MiB, capped by the space free; undefined: sized from the free space. */
  diskMiB?: number;
  /** Booted as an AMD SEV-SNP guest, its memory encrypted (`--cvm`); a plain VM otherwise. */
  confidential?: boolean;
}

/**
 * Parse a memory/disk size into MiB. A bare number is already MiB; a string may
 * carry a binary unit suffix, so "4G" is 4096, "512M" is 512, "2048" is 2048.
 * Throws on a non-positive or unparseable value so a malformed spec fails
 * loudly rather than booting a 0 MiB VM.
 */
export function parseMemoryToMiB(value: number | string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`invalid memory value: ${value}`);
    return Math.round(value);
  }
  const match = SIZE_PATTERN.exec(value);
  if (!match) throw new Error(`invalid memory value: "${value}"`);
  const amount = parseFloat(match[1]);
  if (amount <= 0) throw new Error(`invalid memory value: "${value}"`);
  const unit = (match[2] ?? 'm').toLowerCase();
  return Math.round(amount * MIB_PER_UNIT[unit]);
}
