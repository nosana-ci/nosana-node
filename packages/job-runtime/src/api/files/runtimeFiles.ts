import type { Container } from 'dockerode';

import {
  type ContainerRuntime,
  findJobContainer,
} from '../runtime/findJobContainer.js';
import {
  inspectContainerFilesInfo,
  statArchivePath,
  statArchivePathOptional,
} from './archiveStat.js';
import {
  attachChangeBadges,
  type ContainerChangesCache,
  createContainerChangesCache,
  filterContainerChanges,
} from './containerChanges.js';
import { runContainerExec, throwExecCommandError } from './containerExec.js';
import {
  assertMutablePath,
  isSameOrAncestorPath,
  normalizeContainerPath,
} from './containerPath.js';
import {
  downloadContainerPath,
  uploadContainerFile,
} from './fileTransfer.js';
import {
  LIST_DIRECTORY_SCRIPT,
  LIST_RECORD_NUL_FIELDS,
  parseDirectoryListing,
} from './parseListing.js';
import {
  ContainerChangesResult,
  ContainerFileStat,
  ContainerFilesError,
  ContainerFilesPort,
  ContainerListResult,
  ContainerMountView,
} from './types.js';

export const DEFAULT_LIST_LIMIT = 1_000;
export const MAX_LIST_LIMIT = 5_000;
/** Default streaming upload cap (512 MiB). */
export const DEFAULT_MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

export interface RuntimeFilesOptions {
  maxUploadBytes?: number;
  changesCacheTtlMs?: number;
  now?: () => number;
}

/**
 * Container filesystem service over the shared Docker/Podman runtime socket:
 * - `info`, `stat`, `download`, `upload`, `changes` use native Engine APIs
 *   (executed by the container daemon).
 * - `list`, `mkdir`, `remove`, `move` use non-TTY `container.exec` with argv
 *   arrays (executed as the container's configured user).
 */
export function createRuntimeFiles(
  docker: ContainerRuntime,
  options: RuntimeFilesOptions = {},
): ContainerFilesPort {
  const defaultMaxUploadBytes =
    options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const changesCache = createContainerChangesCache({
    ttlMs: options.changesCacheTtlMs,
    now: options.now,
  });
  const resolve = (jobId: string, op?: string) =>
    findJobContainer(docker, jobId, op, 'file access');

  return {
    info: async (jobId, opts) =>
      inspectContainerFilesInfo(await resolve(jobId, opts.op)),
    list: async (jobId, opts) =>
      listDirectory(await resolve(jobId, opts.op), opts, changesCache),
    stat: async (jobId, opts) =>
      statPath(await resolve(jobId, opts.op), opts.path),
    changes: async (jobId, opts) =>
      listChanges(await resolve(jobId, opts.op), opts, changesCache),
    download: async (jobId, opts) =>
      downloadContainerPath(await resolve(jobId, opts.op), opts),
    upload: async (jobId, input) =>
      uploadContainerFile(
        () => resolve(jobId, input.op),
        input,
        defaultMaxUploadBytes,
        changesCache,
      ),
    mkdir: async (jobId, opts) =>
      mkdirPath(
        await resolve(jobId, opts.op),
        opts.path,
        opts.recursive ?? false,
        changesCache,
      ),
    remove: async (jobId, opts) =>
      removePath(
        await resolve(jobId, opts.op),
        opts.path,
        opts.recursive ?? false,
        changesCache,
      ),
    move: async (jobId, opts) =>
      movePath(
        await resolve(jobId, opts.op),
        opts.from,
        opts.to,
        opts.overwrite ?? false,
        changesCache,
      ),
  };
}

async function listDirectory(
  container: Container,
  options: { path: string; limit?: number; includeChanges?: boolean },
  changesCache: ContainerChangesCache,
): Promise<ContainerListResult> {
  const dirPath = normalizeContainerPath(options.path, 'path');
  const effectiveLimit = clampListLimit(options.limit);

  const execResult = await runContainerExec(
    container,
    ['/bin/sh', '-c', LIST_DIRECTORY_SCRIPT, '--', dirPath, String(effectiveLimit)],
    { stopAfterNulCount: (effectiveLimit + 1) * LIST_RECORD_NUL_FIELDS },
  );
  if (execResult.exitCode !== 0) {
    throwExecCommandError('list directory', execResult);
  }

  const listing = parseDirectoryListing(
    execResult.stdout,
    dirPath,
    effectiveLimit,
    Boolean(execResult.stoppedEarly),
  );
  if (options.includeChanges) {
    await attachChangeBadges(container, listing, changesCache);
  }
  return listing;
}

async function listChanges(
  container: Container,
  options: { fresh?: boolean; prefix?: string; limit?: number },
  changesCache: ContainerChangesCache,
): Promise<ContainerChangesResult> {
  const prefix =
    options.prefix !== undefined
      ? normalizeContainerPath(options.prefix, 'prefix')
      : undefined;
  const allChanges = await changesCache.get(container, options.fresh);
  return filterContainerChanges(allChanges, { prefix, limit: options.limit });
}

async function statPath(
  container: Container,
  rawPath: string,
): Promise<ContainerFileStat> {
  const targetPath = normalizeContainerPath(rawPath, 'path');
  const stat = await statArchivePath(container, targetPath);
  return {
    name: stat.name,
    path: stat.path,
    type: stat.type,
    size: stat.size,
    mode: stat.mode,
    mtime: stat.mtime,
    ...(stat.symlinkTarget ? { symlinkTarget: stat.symlinkTarget } : {}),
  };
}

async function mkdirPath(
  container: Container,
  rawPath: string,
  recursive: boolean,
  changesCache: ContainerChangesCache,
): Promise<{ path: string }> {
  const targetPath = normalizeContainerPath(rawPath, 'path');
  assertMutablePath(targetPath, 'create');
  await assertNotReadonlyMount(container, targetPath, 'create directory in');

  const cmd = recursive
    ? ['mkdir', '-p', '--', targetPath]
    : ['mkdir', '--', targetPath];
  const result = await runContainerExec(container, cmd);
  if (result.exitCode !== 0) {
    throwExecCommandError('create directory', result);
  }
  changesCache.invalidate(container.id);
  return { path: targetPath };
}

async function removePath(
  container: Container,
  rawPath: string,
  recursive: boolean,
  changesCache: ContainerChangesCache,
): Promise<{ path: string }> {
  const targetPath = normalizeContainerPath(rawPath, 'path');
  assertMutablePath(targetPath, 'delete');
  await assertSafeMountMutation(container, targetPath, 'delete', recursive);

  if (recursive) {
    const result = await runContainerExec(container, [
      'rm',
      '-rf',
      '--',
      targetPath,
    ]);
    if (result.exitCode !== 0) {
      throwExecCommandError('delete path', result);
    }
    changesCache.invalidate(container.id);
    return { path: targetPath };
  }

  const result = await runContainerExec(container, ['rm', '--', targetPath]);
  if (result.exitCode !== 0) {
    await retryEmptyDirRemove(container, targetPath, result);
  }
  changesCache.invalidate(container.id);
  return { path: targetPath };
}

async function retryEmptyDirRemove(
  container: Container,
  targetPath: string,
  rmResult: { exitCode: number; stdout: Buffer; stderr: Buffer },
): Promise<void> {
  const stderr = rmResult.stderr.toString('utf8').toLowerCase();
  if (!stderr.includes('is a directory')) {
    throwExecCommandError('delete path', rmResult);
  }
  const rmdirResult = await runContainerExec(container, [
    'rmdir',
    '--',
    targetPath,
  ]);
  if (rmdirResult.exitCode !== 0) {
    throwExecCommandError('delete directory', rmdirResult);
  }
}

async function movePath(
  container: Container,
  rawFrom: string,
  rawTo: string,
  overwrite: boolean,
  changesCache: ContainerChangesCache,
): Promise<{ from: string; to: string }> {
  const from = normalizeContainerPath(rawFrom, 'from');
  const to = normalizeContainerPath(rawTo, 'to');
  assertMutablePath(from, 'move');
  assertMutablePath(to, 'move to');
  await assertSafeMountMutation(container, from, 'move', true);
  await assertNotReadonlyMount(container, to, 'move into');
  await assertMoveDestinationAvailable(container, to, overwrite);

  const result = await runContainerExec(container, ['mv', '--', from, to]);
  if (result.exitCode !== 0) {
    throwExecCommandError('move path', result);
  }
  changesCache.invalidate(container.id);
  return { from, to };
}

async function assertMoveDestinationAvailable(
  container: Container,
  to: string,
  overwrite: boolean,
): Promise<void> {
  const existing = await statArchivePathOptional(container, to);
  if (!existing) return;
  if (existing.type === 'directory') {
    throw new ContainerFilesError(
      `Destination is an existing directory: ${to}`,
      409,
    );
  }
  if (!overwrite) {
    throw new ContainerFilesError(
      `Destination already exists: ${to} (pass overwrite=true to replace)`,
      409,
    );
  }
}

async function assertSafeMountMutation(
  container: Container,
  targetPath: string,
  action: string,
  crossesSubtree: boolean,
): Promise<void> {
  const mounts = await readContainerMounts(container);
  for (const mount of mounts) {
    if (mount.readonly && isSameOrAncestorPath(mount.destination, targetPath)) {
      throw new ContainerFilesError(
        `Cannot ${action} inside read-only mount '${mount.destination}'`,
        403,
      );
    }
    if (crossesSubtree && isSameOrAncestorPath(targetPath, mount.destination)) {
      throw new ContainerFilesError(
        `Cannot ${action} '${targetPath}' because it contains or is mount '${mount.destination}'`,
        409,
      );
    }
  }
}

async function assertNotReadonlyMount(
  container: Container,
  targetPath: string,
  action: string,
): Promise<void> {
  const mounts = await readContainerMounts(container);
  const roMount = mounts.find(
    (mount) =>
      mount.readonly && isSameOrAncestorPath(mount.destination, targetPath),
  );
  if (roMount) {
    throw new ContainerFilesError(
      `Cannot ${action} read-only mount '${roMount.destination}'`,
      403,
    );
  }
}

async function readContainerMounts(
  container: Container,
): Promise<ContainerMountView[]> {
  const info = await inspectContainerFilesInfo(container).catch(() => undefined);
  return info?.mounts ?? [];
}

function clampListLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIST_LIMIT;
  const floored = Math.floor(value);
  if (floored < 1) return 1;
  if (floored > MAX_LIST_LIMIT) return MAX_LIST_LIMIT;
  return floored;
}
