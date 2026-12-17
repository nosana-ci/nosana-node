import path from 'path';
import type { Container } from 'dockerode';

import { isSameOrAncestorPath } from './containerPath.js';
import { mapDockerChangeKind } from './fileMode.js';
import {
  ContainerChangeEntry,
  ContainerChangeKind,
  ContainerChangesResult,
  ContainerFileEntry,
  ContainerFilesError,
  ContainerListResult,
} from './types.js';

const DEFAULT_CHANGES_TTL_MS = 5_000;
export const DEFAULT_CHANGES_LIMIT = 5_000;
export const MAX_CHANGES_LIMIT = 20_000;

interface RawDockerChange {
  Path?: string;
  Kind?: number;
}

interface CachedChanges {
  expiresAt: number;
  promise: Promise<ContainerChangeEntry[]>;
}

export interface ContainerChangesCache {
  get(container: Container, fresh?: boolean): Promise<ContainerChangeEntry[]>;
  invalidate(containerId: string): void;
}

/**
 * Short-lived per-container cache for `GET /containers/{id}/changes` so rapid
 * folder clicks with `changes=true` do not rescan overlayfs on every request.
 * Mutating routes invalidate the cache immediately.
 */
export function createContainerChangesCache({
  ttlMs = DEFAULT_CHANGES_TTL_MS,
  now = Date.now,
}: {
  ttlMs?: number;
  now?: () => number;
} = {}): ContainerChangesCache {
  const entries = new Map<string, CachedChanges>();

  return {
    get(container: Container, fresh = false): Promise<ContainerChangeEntry[]> {
      const currentTime = now();
      const cached = entries.get(container.id);
      if (!fresh && cached && cached.expiresAt > currentTime) {
        return cached.promise;
      }

      const promise = readContainerChanges(container).catch((error) => {
        if (entries.get(container.id)?.promise === promise) {
          entries.delete(container.id);
        }
        throw error;
      });
      entries.set(container.id, { expiresAt: currentTime + ttlMs, promise });
      return promise;
    },

    invalidate(containerId: string): void {
      entries.delete(containerId);
    },
  };
}

/** Filters and caps a container changes list by optional path prefix and limit. */
export function filterContainerChanges(
  allChanges: ContainerChangeEntry[],
  options: { prefix?: string; limit?: number } = {},
): ContainerChangesResult {
  const effectiveLimit = clampChangesLimit(options.limit);
  const { prefix } = options;
  const filtered = prefix
    ? allChanges.filter((item) => isSameOrAncestorPath(prefix, item.path))
    : allChanges;

  if (filtered.length > effectiveLimit) {
    return {
      changes: filtered.slice(0, effectiveLimit),
      truncated: true,
    };
  }
  return { changes: filtered, truncated: false };
}

/** Reads container writable-layer diff entries (`GET /containers/{id}/changes`). */
export async function readContainerChanges(
  container: Container,
): Promise<ContainerChangeEntry[]> {
  try {
    const raw = (await container.changes()) as RawDockerChange[] | null;
    if (!Array.isArray(raw)) return [];
    const entries: ContainerChangeEntry[] = [];
    for (const item of raw) {
      if (typeof item?.Path !== 'string' || typeof item.Kind !== 'number') {
        continue;
      }
      const kind = mapDockerChangeKind(item.Kind);
      if (kind) entries.push({ path: item.Path, kind });
    }
    return entries;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Container changes lookup failed: ${detail}`);
    throw new ContainerFilesError(
      'Could not read container filesystem changes',
      502,
    );
  }
}

/**
 * Overlays `added` / `modified` badges from the container's writable layer
 * onto a directory listing, propagating `modified` up to ancestor folders.
 */
export async function attachChangeBadges(
  container: Container,
  listing: ContainerListResult,
  cache: ContainerChangesCache,
): Promise<void> {
  const changes = await cache.get(container).catch(() => []);
  if (changes.length === 0) return;

  const exactChanges = new Map<string, ContainerChangeKind>();
  const modifiedParents = new Set<string>();

  for (const { path: changedPath, kind } of changes) {
    if (kind === 'deleted') continue;
    exactChanges.set(changedPath, kind);
    collectAncestorDirs(changedPath, modifiedParents);
  }

  for (const entry of listing.entries) {
    applyEntryChangeBadge(entry, exactChanges, modifiedParents);
  }
}

function collectAncestorDirs(filePath: string, target: Set<string>): void {
  let parent = path.posix.dirname(filePath);
  while (parent && parent !== '/') {
    target.add(parent);
    const next = path.posix.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
}

function applyEntryChangeBadge(
  entry: ContainerFileEntry,
  exactChanges: Map<string, ContainerChangeKind>,
  modifiedParents: Set<string>,
): void {
  const direct = exactChanges.get(entry.path);
  if (direct) {
    entry.change = direct;
    return;
  }
  if (entry.type === 'directory' && modifiedParents.has(entry.path)) {
    entry.change = 'modified';
  }
}

function clampChangesLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_CHANGES_LIMIT;
  }
  const floored = Math.floor(value);
  if (floored < 1) return 1;
  if (floored > MAX_CHANGES_LIMIT) return MAX_CHANGES_LIMIT;
  return floored;
}
