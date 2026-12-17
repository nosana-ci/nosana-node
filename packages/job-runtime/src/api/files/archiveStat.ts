import path from 'path';
import type { Container } from 'dockerode';

import {
  assertDownloadablePath,
  normalizeContainerPath,
} from './containerPath.js';
import { parseGoFileMode } from './fileMode.js';
import {
  ContainerFilesError,
  ContainerFilesInfo,
  ContainerFileStat,
  ContainerMountView,
} from './types.js';

const MAX_SYMLINK_HOPS = 10;

interface DockerPathStatHeader {
  name?: string;
  size?: number;
  mode?: number;
  mtime?: string;
  linkTarget?: string;
}

interface ArchiveInfoResponse {
  headers?: Record<string, string | string[] | undefined>;
  resume?: () => void;
}

export interface ResolvedArchiveStat extends ContainerFileStat {
  isSpecial: boolean;
}

/**
 * Calls Docker/Podman `HEAD /containers/{id}/archive` and decodes the
 * `X-Docker-Container-Path-Stat` header. Works even on distroless containers.
 */
export async function statArchivePath(
  container: Container,
  targetPath: string,
): Promise<ResolvedArchiveStat> {
  let response: ArchiveInfoResponse;
  try {
    response = (await container.infoArchive({
      path: targetPath,
    })) as ArchiveInfoResponse;
  } catch (error) {
    throw mapDockerArchiveError(error, targetPath);
  }
  response?.resume?.();

  const headerValue = readPathStatHeader(response, targetPath);
  const parsed = decodePathStatHeader(headerValue, targetPath);
  return buildArchiveStat(parsed, targetPath);
}

/**
 * Returns the archive stat for `targetPath`, or `undefined` if it does not exist.
 */
export async function statArchivePathOptional(
  container: Container,
  targetPath: string,
): Promise<ResolvedArchiveStat | undefined> {
  try {
    return await statArchivePath(container, targetPath);
  } catch (error) {
    if (error instanceof ContainerFilesError && error.status === 404) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Follows symlinks (up to {@link MAX_SYMLINK_HOPS}). Used both for downloads
 * (guarding against virtual-FS / special-file traps) and uploads (allowing
 * symlinked parent directories such as `/var/run` or `/lib`).
 */
export async function resolveContainerTarget(
  container: Container,
  initialPath: string,
  options: { checkDownloadable?: boolean } = {},
): Promise<ResolvedArchiveStat> {
  let currentPath = initialPath;
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    if (options.checkDownloadable) {
      assertDownloadablePath(currentPath);
    }
    const stat = await statArchivePath(container, currentPath);
    if (stat.type !== 'symlink') {
      if (options.checkDownloadable && stat.isSpecial) {
        throw new ContainerFilesError(
          `Cannot download special file '${stat.path}'`,
          400,
        );
      }
      return stat;
    }
    currentPath = resolveSymlinkStep(currentPath, stat.symlinkTarget);
  }
  throw new ContainerFilesError(
    `Too many symbolic links while resolving '${initialPath}'`,
    400,
  );
}

/**
 * Reads container working directory, configured user, and container-side mount
 * destinations (intentionally omitting host `Source` paths).
 */
export async function inspectContainerFilesInfo(
  container: Container,
): Promise<ContainerFilesInfo> {
  try {
    const info = await container.inspect();
    const rawWorkingDir = info?.Config?.WorkingDir?.trim();
    const workingDir =
      rawWorkingDir && rawWorkingDir.startsWith('/')
        ? normalizeContainerPath(rawWorkingDir, 'workingDir')
        : '/';
    const rawUser = info?.Config?.User?.trim();
    return {
      workingDir,
      user: rawUser || 'root',
      mounts: extractContainerMounts(info?.Mounts),
    };
  } catch (error) {
    logDaemonError('inspect container', error);
    throw new ContainerFilesError(
      'Could not inspect container filesystem info',
      502,
    );
  }
}

/**
 * Reads numeric `uid[:gid]` from a container's config so `putArchive` creates
 * files owned by the container's configured numeric user when present.
 */
export async function readContainerNumericOwner(
  container: Container,
): Promise<{ uid: number; gid: number }> {
  try {
    const info = await container.inspect();
    const userSpec = info?.Config?.User?.trim();
    if (!userSpec) return { uid: 0, gid: 0 };
    const [rawUid, rawGid] = userSpec.split(':');
    if (!/^\d+$/.test(rawUid ?? '')) return { uid: 0, gid: 0 };
    const uid = Number.parseInt(rawUid, 10);
    const gid =
      rawGid && /^\d+$/.test(rawGid) ? Number.parseInt(rawGid, 10) : uid;
    return { uid, gid };
  } catch {
    return { uid: 0, gid: 0 };
  }
}

/**
 * Maps dockerode archive errors into {@link ContainerFilesError} statuses while
 * keeping raw daemon error text (which can include host overlay2 paths) in
 * server logs only.
 */
export function mapDockerArchiveError(
  error: unknown,
  targetPath: string,
): ContainerFilesError {
  if (error instanceof ContainerFilesError) return error;
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;

  if (statusCode === 404) {
    return new ContainerFilesError(`Path not found: ${targetPath}`, 404);
  }
  if (statusCode === 403) {
    return new ContainerFilesError(`Permission denied: ${targetPath}`, 403);
  }
  logDaemonError(`archive operation on '${targetPath}'`, error);
  if (statusCode === 400) {
    return new ContainerFilesError(
      `Invalid path request for '${targetPath}'`,
      400,
    );
  }
  return new ContainerFilesError(
    `Container archive operation failed for '${targetPath}'`,
    502,
  );
}

function resolveSymlinkStep(
  currentPath: string,
  symlinkTarget: string | undefined,
): string {
  if (!symlinkTarget) {
    throw new ContainerFilesError(
      `Cannot resolve symlink '${currentPath}'`,
      400,
    );
  }
  const nextRaw = symlinkTarget.startsWith('/')
    ? symlinkTarget
    : path.posix.resolve(path.posix.dirname(currentPath), symlinkTarget);
  return normalizeContainerPath(nextRaw, 'symlink target');
}

function readPathStatHeader(
  response: ArchiveInfoResponse,
  targetPath: string,
): string {
  const rawHeader = response?.headers?.['x-docker-container-path-stat'];
  const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!headerValue) {
    throw new ContainerFilesError(
      `Container runtime did not return stat metadata for '${targetPath}'`,
      502,
    );
  }
  return headerValue;
}

function buildArchiveStat(
  parsed: DockerPathStatHeader,
  targetPath: string,
): ResolvedArchiveStat {
  const { type, mode, isSpecial } = parseGoFileMode(parsed.mode ?? 0);
  const name =
    parsed.name && parsed.name !== '.'
      ? parsed.name
      : path.posix.basename(targetPath) || '/';
  const size =
    typeof parsed.size === 'number' && parsed.size >= 0 ? parsed.size : 0;

  return {
    name,
    path: targetPath,
    type,
    size,
    mode,
    mtime: normalizeMtime(parsed.mtime),
    ...(type === 'symlink' && parsed.linkTarget
      ? { symlinkTarget: parsed.linkTarget }
      : {}),
    isSpecial,
  };
}

function extractContainerMounts(rawMounts: unknown): ContainerMountView[] {
  if (!Array.isArray(rawMounts)) return [];
  const result: ContainerMountView[] = [];
  for (const mount of rawMounts) {
    const destination =
      typeof mount?.Destination === 'string' ? mount.Destination.trim() : '';
    if (!destination.startsWith('/')) continue;
    result.push({
      destination: normalizeContainerPath(destination, 'mount destination'),
      type:
        typeof mount?.Type === 'string' && mount.Type ? mount.Type : 'unknown',
      readonly: mount?.RW === false,
    });
  }
  result.sort((a, b) => a.destination.localeCompare(b.destination));
  return result;
}

function decodePathStatHeader(
  headerValue: string,
  targetPath: string,
): DockerPathStatHeader {
  try {
    return JSON.parse(
      Buffer.from(headerValue, 'base64').toString('utf8'),
    ) as DockerPathStatHeader;
  } catch {
    throw new ContainerFilesError(
      `Invalid stat metadata returned for '${targetPath}'`,
      502,
    );
  }
}

function normalizeMtime(value?: string): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function logDaemonError(context: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`Container files ${context} failed: ${detail}`);
}
