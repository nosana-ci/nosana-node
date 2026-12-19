import type { Container } from 'dockerode';

import {
  type ContainerRuntime,
  findJobContainer,
} from '../runtime/findJobContainer.js';
import { statArchivePath } from './archiveStat.js';
import {
  type ContainerChangesCache,
  createContainerChangesCache,
  filterContainerChanges,
} from './containerChanges.js';
import { runContainerExec, throwExecCommandError } from './containerExec.js';
import {
  inspectContainerFilesInfo,
  type VolumeLookup,
} from './containerMounts.js';
import { normalizeContainerPath } from './containerPath.js';
import { createDirectoryCache } from './directoryCache.js';
import {
  assertFileDestination,
  mutationPath,
  type MutationContext,
} from './mutationPath.js';
import { downloadContainerPath, uploadContainerFile } from './fileTransfer.js';
import {
  ContainerChangesResult,
  ContainerFileStat,
  ContainerFilesPort,
} from './types.js';

/** Default streaming upload cap (512 MiB). */
export const DEFAULT_MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

export interface RuntimeFilesOptions {
  volumes?: VolumeLookup;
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
  const directories = createDirectoryCache(changesCache, options.now);
  const resolve = (jobId: string, op?: string) =>
    findJobContainer(docker, jobId, op, 'file access');
  const inspect = (container: Container) =>
    inspectContainerFilesInfo(container, options.volumes);

  async function mutate<T>(
    container: Container,
    action: (context: MutationContext) => Promise<T>,
  ): Promise<T> {
    const info = await inspect(container);
    try {
      return await action({ container, ...info });
    } finally {
      // An interrupted upload or recursive delete can have partial effects.
      directories.invalidate();
      changesCache.invalidate(container.id);
    }
  }

  return {
    invalidateListings: directories.invalidate,
    info: async (jobId, opts) => inspect(await resolve(jobId, opts.op)),
    list: async (jobId, opts) =>
      directories.list(await resolve(jobId, opts.op), opts),
    stat: async (jobId, opts) =>
      statPath(await resolve(jobId, opts.op), opts.path),
    changes: async (jobId, opts) =>
      listChanges(await resolve(jobId, opts.op), opts, changesCache),
    download: async (jobId, opts) =>
      downloadContainerPath(await resolve(jobId, opts.op), opts),
    upload: async (jobId, input) =>
      mutate(await resolve(jobId, input.op), (context) =>
        uploadContainerFile(context, input, defaultMaxUploadBytes),
      ),
    mkdir: async (jobId, opts) =>
      mutate(await resolve(jobId, opts.op), (context) =>
        mkdirPath(context, opts),
      ),
    remove: async (jobId, opts) =>
      mutate(await resolve(jobId, opts.op), (context) =>
        removePath(context, opts),
      ),
    move: async (jobId, opts) =>
      mutate(await resolve(jobId, opts.op), (context) =>
        movePath(context, opts),
      ),
  };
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
  { container, mounts }: MutationContext,
  options: { path: string; recursive?: boolean },
): Promise<{ path: string }> {
  const path = normalizeContainerPath(options.path);
  const target = await mutationPath(container, mounts, path, 'create');
  const cmd = options.recursive
    ? ['mkdir', '-p', '--', target]
    : ['mkdir', '--', target];
  const result = await runContainerExec(container, cmd);
  if (result.exitCode !== 0) throwExecCommandError('create directory', result);
  return { path };
}

async function removePath(
  { container, mounts }: MutationContext,
  options: { path: string; recursive?: boolean },
): Promise<{ path: string }> {
  const path = normalizeContainerPath(options.path);
  const target = await mutationPath(container, mounts, path, 'delete');
  const cmd = options.recursive
    ? ['rm', '-rf', '--', target]
    : ['rm', '--', target];
  const result = await runContainerExec(container, cmd);
  if (result.exitCode !== 0) {
    if (options.recursive) throwExecCommandError('delete path', result);
    await retryEmptyDirRemove(container, target, result);
  }
  return { path };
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
  { container, mounts }: MutationContext,
  options: { from: string; to: string; overwrite?: boolean },
): Promise<{ from: string; to: string }> {
  const from = normalizeContainerPath(options.from, 'from');
  const to = normalizeContainerPath(options.to, 'to');
  const source = await mutationPath(container, mounts, from, 'move');
  const destination = await mutationPath(container, mounts, to, 'move to');
  await assertFileDestination(container, destination, options);

  const result = await runContainerExec(container, [
    'mv',
    '--',
    source,
    destination,
  ]);
  if (result.exitCode !== 0) throwExecCommandError('move path', result);
  return { from, to };
}
