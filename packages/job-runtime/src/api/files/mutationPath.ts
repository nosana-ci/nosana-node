import path from 'path';
import type { Container } from 'dockerode';

import {
  MAX_SYMLINK_HOPS,
  resolveSymlinkStep,
  statArchivePathOptional,
} from './archiveStat.js';
import {
  assertMutablePath,
  isSameOrAncestorPath,
  normalizeContainerPath,
} from './containerPath.js';
import { ContainerFilesError, type ContainerMountView } from './types.js';

export type MutationContext = {
  container: Container;
  mounts: ContainerMountView[];
  user: string;
};

type Mutation = 'create' | 'delete' | 'move' | 'move to' | 'upload to';

/**
 * Check both the requested path and each redirected path. A move or unlink
 * operates on the final entry itself, so only resolve its parent directories.
 * This preflight cannot pin a path across engine calls.
 */
export async function mutationPath(
  container: Container,
  mounts: ContainerMountView[],
  requested: string,
  action: Mutation,
): Promise<string> {
  let target = requested;
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    checkTarget(target, action, mounts);
    const redirected = await redirectParent(container, target, action);
    if (!redirected) return target;
    target = redirected;
  }
  throw new ContainerFilesError(
    'Too many symbolic links in mutation path',
    400,
  );
}

/** Both move and upload can replace a file. Never let the engine or mv
 * interpret a link at the destination as a directory to write through. */
export async function assertFileDestination(
  container: Container,
  target: string,
  options: { overwrite?: boolean },
): Promise<void> {
  const existing = await statArchivePathOptional(container, target);
  if (!existing) return;
  if (existing.type === 'directory') {
    throw new ContainerFilesError(
      `Destination is an existing directory: ${target}`,
      409,
    );
  }
  if (existing.type !== 'file') {
    throw new ContainerFilesError('Only regular files can be replaced', 403);
  }
  if (!options.overwrite) {
    throw new ContainerFilesError(
      `Destination already exists: ${target} (pass overwrite=true to replace)`,
      409,
    );
  }
}

function checkTarget(
  target: string,
  action: Mutation,
  mounts: ContainerMountView[],
) {
  assertMutablePath(target, action);
  for (const mount of mounts) {
    if (mount.readonly && isSameOrAncestorPath(mount.destination, target)) {
      throw new ContainerFilesError(
        `Cannot ${action} inside read-only mount '${mount.destination}'`,
        403,
      );
    }
    if (
      action !== 'create' &&
      isSameOrAncestorPath(target, mount.destination)
    ) {
      throw new ContainerFilesError(
        `Cannot ${action} '${target}' because it contains or is mount '${mount.destination}'`,
        409,
      );
    }
  }
}

async function redirectParent(
  container: Container,
  target: string,
  action: Mutation,
) {
  const segments = target.slice(1).split('/');
  let parent = '/';
  for (let i = 0; i < segments.length - 1; i++) {
    parent = path.posix.join(parent, segments[i]);
    const entry = await statArchivePathOptional(container, parent);
    if (!entry) {
      if (action !== 'upload to') return;
      throw new ContainerFilesError(
        `Parent directory not found: ${parent}`,
        404,
      );
    }
    if (entry.type === 'symlink') {
      const resolved = resolveSymlinkStep(parent, entry.symlinkTarget);
      return normalizeContainerPath(
        path.posix.join(resolved, ...segments.slice(i + 1)),
      );
    }
    if (entry.type !== 'directory') {
      throw new ContainerFilesError(
        `Parent path is not a directory: ${parent}`,
        400,
      );
    }
  }
}
