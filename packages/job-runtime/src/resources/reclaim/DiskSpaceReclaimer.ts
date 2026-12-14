import { describeError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { ResourceRecords } from '../records.js';
import {
  GIB,
  probeContainerStorageFreeBytes,
  type FreeBytesProbe,
} from './diskSpace.js';
import {
  mergeProtected,
  selectEvictionCandidates,
  type EvictionCandidate,
} from './selectEvictionCandidates.js';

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
    const requiredFreeBytes =
      Math.max(0, targetFreeGb) * GIB + Math.max(0, options.neededBytes ?? 0);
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

    const candidates = selectEvictionCandidates({
      records: this.deps.records,
      marketImages: this.deps.getMarketImages?.(),
      marketVolumes: this.deps.getMarketVolumes?.(),
      protectedImages: mergeProtected(
        this.deps.protectedImages?.(),
        options.protectedImages,
      ),
      protectedVolumes: mergeProtected(
        this.deps.protectedVolumes?.(),
        options.protectedVolumes,
      ),
      pruneRequired,
    });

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
