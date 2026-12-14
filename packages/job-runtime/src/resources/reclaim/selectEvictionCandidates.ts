import type { ResourceRecords } from '../records.js';

export type EvictionCandidate =
  | {
      kind: 'volume';
      key: string;
      volume: string;
      lastUsedMs: number;
      required: boolean;
    }
  | {
      kind: 'image';
      key: string;
      lastUsedMs: number;
      required: boolean;
    };

export interface SelectEvictionCandidatesInput {
  records: ResourceRecords;
  marketImages?: Iterable<string>;
  marketVolumes?: Iterable<string>;
  protectedImages?: Iterable<string>;
  protectedVolumes?: Iterable<string>;
  pruneRequired: boolean;
}

/**
 * Selects and orders tracked volumes and images for LRU eviction:
 * Tier 1 (non-market-required) oldest-first, followed by Tier 2 (unused
 * market-required) oldest-first when `pruneRequired` is true.
 */
export function selectEvictionCandidates(
  input: SelectEvictionCandidatesInput,
): EvictionCandidate[] {
  const marketImages = new Set(input.marketImages);
  const marketVolumes = new Set(input.marketVolumes);
  const protectedImages = new Set(input.protectedImages);
  const protectedVolumes = new Set(input.protectedVolumes);

  const candidates = [
    ...collectVolumeCandidates(input.records, marketVolumes, protectedVolumes),
    ...collectImageCandidates(input.records, marketImages, protectedImages),
  ];

  const byOldest = (a: EvictionCandidate, b: EvictionCandidate) =>
    a.lastUsedMs - b.lastUsedMs;
  const tier1 = candidates.filter((c) => !c.required).sort(byOldest);
  if (!input.pruneRequired) return tier1;
  const tier2 = candidates.filter((c) => c.required).sort(byOldest);
  return [...tier1, ...tier2];
}

export function mergeProtected(
  base?: Iterable<string>,
  extra?: Iterable<string>,
): Set<string> {
  const result = new Set<string>(base);
  if (extra) {
    for (const item of extra) result.add(item);
  }
  return result;
}

function collectVolumeCandidates(
  records: ResourceRecords,
  marketVolumes: Set<string>,
  protectedVolumes: Set<string>,
): EvictionCandidate[] {
  const candidates: EvictionCandidate[] = [];
  for (const [key, record] of Object.entries(records.listVolumeResources())) {
    if (protectedVolumes.has(key) || protectedVolumes.has(record.volume)) {
      continue;
    }
    candidates.push({
      kind: 'volume',
      key,
      volume: record.volume,
      lastUsedMs: toTimestampMs(record.lastUsed),
      required: Boolean(record.required) || marketVolumes.has(key),
    });
  }
  return candidates;
}

function collectImageCandidates(
  records: ResourceRecords,
  marketImages: Set<string>,
  protectedImages: Set<string>,
): EvictionCandidate[] {
  const candidates: EvictionCandidate[] = [];
  for (const [key, record] of Object.entries(records.listImageResources())) {
    if (protectedImages.has(key)) continue;
    candidates.push({
      kind: 'image',
      key,
      lastUsedMs: toTimestampMs(record.lastUsed),
      required: Boolean(record.required) || marketImages.has(key),
    });
  }
  return candidates;
}

function toTimestampMs(value: Date | string | undefined): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? 0 : ms;
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? 0 : ms;
  }
  return 0;
}
