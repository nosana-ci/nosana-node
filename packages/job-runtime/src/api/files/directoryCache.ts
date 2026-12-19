import type { Container } from 'dockerode';
import {
  indexChangeBadges,
  type ContainerChangesCache,
} from './containerChanges.js';
import { runContainerExec, throwExecCommandError } from './containerExec.js';
import { normalizeContainerPath } from './containerPath.js';
import {
  LIST_DIRECTORY_SCRIPT,
  LIST_RECORD_NUL_FIELDS,
  parseDirectoryListing,
} from './parseListing.js';
import type {
  ContainerChangeEntry,
  ContainerFilesPort,
  ContainerListResult,
} from './types.js';

const DEFAULT_LIST_LIMIT = 1_000;
const MAX_LIST_LIMIT = 5_000;
const MAX_FOLDERS = 16;
const MAX_CACHEABLE_BYTES = 512 * 1024;
const TTL_MS = 2_000;

type BadgeIndex = ReturnType<typeof indexChangeBadges>;

type Folder = {
  expiresAt: number;
  listing: Promise<ContainerListResult>;
};

export function createDirectoryCache(
  changes: ContainerChangesCache,
  now = Date.now,
) {
  const folders = new Map<string, Folder>();
  const indexes = new WeakMap<ContainerChangeEntry[], BadgeIndex>();

  async function list(
    container: Container,
    options: Parameters<ContainerFilesPort['list']>[1],
  ) {
    const path = normalizeContainerPath(options.path);
    const limit = clampListLimit(options.limit);
    const key = JSON.stringify([container.id, path, limit]);
    const hit = folders.get(key);
    folders.delete(key);
    const folder =
      hit && !options.fresh && hit.expiresAt > now()
        ? hit
        : loadFolder(container, path, limit, () => {
            if (folders.get(key) === folder) folders.delete(key);
          });
    folders.set(key, folder);
    if (folders.size > MAX_FOLDERS) {
      const oldest = folders.keys().next();
      if (!oldest.done) folders.delete(oldest.value);
    }

    if (!options.includeChanges) return folder.listing;
    const [listing, diff] = await Promise.all([
      folder.listing,
      changes.get(container, options.fresh).catch(() => undefined),
    ]);
    if (!diff?.length) return listing;
    const decorate = indexes.get(diff) ?? indexChangeBadges(diff);
    indexes.set(diff, decorate);
    return decorate(listing);
  }

  function loadFolder(
    container: Container,
    path: string,
    limit: number,
    forget: () => void,
  ): Folder {
    const listing = readDirectory(container, path, limit, forget).catch(
      (error) => {
        forget();
        throw error;
      },
    );
    return { expiresAt: now() + TTL_MS, listing };
  }

  // Operations in a job can share storage, so a write can affect several containers.
  return { list, invalidate: () => folders.clear() };
}

async function readDirectory(
  container: Container,
  path: string,
  limit: number,
  forget: () => void,
) {
  const result = await runContainerExec(
    container,
    ['/bin/sh', '-c', LIST_DIRECTORY_SCRIPT, '--', path, String(limit)],
    { stopAfterNulCount: (limit + 1) * LIST_RECORD_NUL_FIELDS },
  );
  if (result.exitCode !== 0) throwExecCommandError('list directory', result);
  if (result.stdout.length > MAX_CACHEABLE_BYTES) forget();
  return parseDirectoryListing(
    result.stdout,
    path,
    limit,
    Boolean(result.stoppedEarly),
  );
}

function clampListLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIST_LIMIT;
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(value)));
}
