import fs from 'fs/promises';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

export const GIB = 1024 ** 3;

export type FreeBytesProbe = () => Promise<number>;

export interface StatfsResult {
  bavail: number | bigint;
  bsize: number | bigint;
}

export type StatfsFn = (targetPath: string) => Promise<StatfsResult>;

const NO_SPACE_PATTERN =
  /\bENOSPC\b|no space left on device|not enough space|disk full/i;

function extractStorageRoot(info: unknown): string | undefined {
  if (!info || typeof info !== 'object') return undefined;
  const record = info as {
    DockerRootDir?: unknown;
    store?: { graphRoot?: unknown };
  };
  if (typeof record.DockerRootDir === 'string' && record.DockerRootDir) {
    return record.DockerRootDir;
  }
  if (typeof record.store?.graphRoot === 'string' && record.store.graphRoot) {
    return record.store.graphRoot;
  }
  return undefined;
}

async function resolveStorageRoot(
  orchestration: Pick<ContainerOrchestrationInterface, 'getConnection'>,
): Promise<string | undefined> {
  if (typeof orchestration.getConnection !== 'function') return undefined;
  const connection = orchestration.getConnection() as
    | { info?: () => Promise<unknown> }
    | undefined;
  if (typeof connection?.info !== 'function') return undefined;
  try {
    return extractStorageRoot(await connection.info());
  } catch {
    return undefined;
  }
}

/**
 * Measures available bytes on the filesystem backing container storage.
 * Probes Docker's `DockerRootDir` or Podman's `store.graphRoot` when readable,
 * falling back to `/` (which inside a container shares the daemon's overlay
 * filesystem).
 */
export async function probeContainerStorageFreeBytes(
  orchestration: Pick<ContainerOrchestrationInterface, 'getConnection'>,
  statfsFn: StatfsFn = fs.statfs,
): Promise<number> {
  const rootDir = await resolveStorageRoot(orchestration);
  if (rootDir) {
    try {
      const stats = await statfsFn(rootDir);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch {
      // Inside a container the host's storage root path is not mounted; fall back to '/'.
    }
  }

  const stats = await statfsFn('/');
  return Number(stats.bavail) * Number(stats.bsize);
}

/**
 * Whether an error (or any wrapped cause / reported download failure)
 * indicates the container storage filesystem ran out of disk space.
 */
export function isNoSpaceError(
  error: unknown,
  visited: Set<unknown> = new Set(),
): boolean {
  if (typeof error === 'string') return NO_SPACE_PATTERN.test(error);
  if (!error || typeof error !== 'object' || visited.has(error)) return false;
  visited.add(error);

  const record = error as {
    code?: unknown;
    errno?: unknown;
    message?: unknown;
    reported?: unknown;
    cause?: unknown;
    json?: unknown;
    originalError?: unknown;
  };

  if (record.code === 'ENOSPC' || record.errno === -28) return true;
  if (typeof record.message === 'string' && NO_SPACE_PATTERN.test(record.message)) {
    return true;
  }
  if (
    Array.isArray(record.reported) &&
    record.reported.some((entry) => isNoSpaceError(entry, visited))
  ) {
    return true;
  }

  return (
    isNoSpaceError(record.cause, visited) ||
    isNoSpaceError(record.json, visited) ||
    isNoSpaceError(record.originalError, visited)
  );
}
