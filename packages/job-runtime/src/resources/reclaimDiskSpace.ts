import { describeError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import {
  GIB,
  probeContainerStorageFreeBytes,
  type FreeBytesProbe,
} from './diskSpace.js';
import type { ResourceRecords } from './records.js';

export const HOURLY_RECLAIM_INTERVAL_MS = 60 * 60 * 1000;

export interface ReclaimOptions {
  /** Additional bytes required on top of `targetFreeGb`. */
  neededBytes?: number;
  /** Evict at least one eligible item even if free space already meets the target. */
  forceEvictOne?: boolean;
  /** Image names that must not be evicted in this sweep. */
  protectedImages?: Iterable<string>;
  /** Volume resource keys or Docker volume names that must not be evicted in this sweep. */
  protectedVolumes?: Iterable<string>;
}

export interface ReclaimResult {
  ok: boolean;
  freedBytes: number;
  evicted: number;
  freeBytes: number;
}

export interface ReclaimLogger {
  log(message: string): void;
  warn(message: string): void;
}

export interface DiskSpaceReclaimerDeps {
  orchestration: Pick<
    ContainerOrchestrationInterface,
    'deleteImage' | 'deleteVolume' | 'getConnection'
  >;
  records: ResourceRecords;
  getMarketImages?: () => Iterable<string>;
  getMarketVolumes?: () => Iterable<string>;
  protectedImages?: () => Iterable<string>;
  protectedVolumes?: () => Iterable<string>;
  getFreeBytes?: FreeBytesProbe;
  log?: ReclaimLogger;
}

type EvictionCandidate =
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

function mergeSets(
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

function orderCandidates(
  candidates: EvictionCandidate[],
  pruneRequired: boolean,
): EvictionCandidate[] {
  const byOldest = (a: EvictionCandidate, b: EvictionCandidate) =>
    a.lastUsedMs - b.lastUsedMs;
  const tier1 = candidates.filter((c) => !c.required).sort(byOldest);
  if (!pruneRequired) return tier1;
  const tier2 = candidates.filter((c) => c.required).sort(byOldest);
  return [...tier1, ...tier2];
}

/**
 * Single centralized LRU disk-space reclaimer shared by the host node's
 * ResourceManager and each job's sidecar runtime. Evicts strictly tracked
 * resources (volumes and images unified by oldest `lastUsed`), preferring
 * non-market items (Tier 1) before falling back to unused market-required
 * items (Tier 2, only when `pruneRequired` is true).
 */
export class DiskSpaceReclaimer {
  private readonly getFreeBytes: FreeBytesProbe;
  private readonly log: ReclaimLogger;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: DiskSpaceReclaimerDeps) {
    this.getFreeBytes =
      deps.getFreeBytes ??
      (() => probeContainerStorageFreeBytes(deps.orchestration));
    this.log = deps.log ?? console;
  }

  /**
   * Reclaims disk space up to `targetFreeGb` (+ optional `neededBytes`),
   * serialized single-flight so concurrent callers never race on the same
   * resources.
   */
  public reclaim(
    targetFreeGb: number,
    pruneRequired: boolean,
    options: ReclaimOptions = {},
  ): Promise<ReclaimResult> {
    const run = this.chain.then(() =>
      this.runSweep(targetFreeGb, pruneRequired, options),
    );
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runSweep(
    targetFreeGb: number,
    pruneRequired: boolean,
    options: ReclaimOptions,
  ): Promise<ReclaimResult> {
    const targetBytes = Math.max(0, targetFreeGb) * GIB;
    const extraBytes = Math.max(0, options.neededBytes ?? 0);
    const requiredFreeBytes = targetBytes + extraBytes;
    const forceEvictOne = Boolean(options.forceEvictOne);

    const initialFreeBytes = await this.getFreeBytes();
    if (requiredFreeBytes <= 0 && !forceEvictOne) {
      return { ok: true, freedBytes: 0, evicted: 0, freeBytes: initialFreeBytes };
    }

    let currentFreeBytes = initialFreeBytes;
    let evicted = 0;

    const isSatisfied = () =>
      currentFreeBytes >= requiredFreeBytes && (!forceEvictOne || evicted >= 1);

    if (isSatisfied()) {
      return { ok: true, freedBytes: 0, evicted: 0, freeBytes: currentFreeBytes };
    }

    const candidates = this.selectCandidates(pruneRequired, options);
    for (const candidate of candidates) {
      if (isSatisfied()) break;

      const deleted = await this.evictCandidate(candidate);
      if (!deleted) continue;

      evicted += 1;
      currentFreeBytes = await this.getFreeBytes();
    }

    return {
      ok: isSatisfied(),
      freedBytes: Math.max(0, currentFreeBytes - initialFreeBytes),
      evicted,
      freeBytes: currentFreeBytes,
    };
  }

  private selectCandidates(
    pruneRequired: boolean,
    options: ReclaimOptions,
  ): EvictionCandidate[] {
    const marketImages = new Set(this.deps.getMarketImages?.() ?? []);
    const marketVolumes = new Set(this.deps.getMarketVolumes?.() ?? []);
    const protectedImages = mergeSets(
      this.deps.protectedImages?.(),
      options.protectedImages,
    );
    const protectedVolumes = mergeSets(
      this.deps.protectedVolumes?.(),
      options.protectedVolumes,
    );

    const candidates = [
      ...collectVolumeCandidates(this.deps.records, marketVolumes, protectedVolumes),
      ...collectImageCandidates(this.deps.records, marketImages, protectedImages),
    ];
    return orderCandidates(candidates, pruneRequired);
  }

  private async evictCandidate(candidate: EvictionCandidate): Promise<boolean> {
    try {
      if (candidate.kind === 'volume') {
        await this.deps.orchestration.deleteVolume(candidate.volume);
        this.deps.records.deleteVolumeResource(candidate.key);
      } else {
        await this.deps.orchestration.deleteImage(candidate.key);
        this.deps.records.deleteImageResource(candidate.key);
      }
      this.log.log(
        `Reclaimed disk space by evicting ${candidate.kind} ${candidate.key}`,
      );
      return true;
    } catch (error) {
      this.log.warn(
        `Skipping ${candidate.kind} ${candidate.key} during disk reclamation: ${describeError(error)}`,
      );
      return false;
    }
  }
}
