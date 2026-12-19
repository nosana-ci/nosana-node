import { VOLUME_TARGET_RESERVED_ROOTS } from '@nosana/types';
import path from 'path';

import { ContainerFilesError } from './types.js';

const MAX_PATH_LENGTH = 4096;

/**
 * Validates and normalizes an absolute POSIX path inside a container.
 * Rejects NUL bytes, empty values, non-absolute paths, and overly long paths.
 */
export function normalizeContainerPath(
  rawPath: unknown,
  field = 'path',
): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new ContainerFilesError(`Expected non-empty ${field}`, 400);
  }
  if (rawPath.length > MAX_PATH_LENGTH) {
    throw new ContainerFilesError(`${field} exceeds maximum length`, 400);
  }
  if (rawPath.includes('\0')) {
    throw new ContainerFilesError(`Invalid ${field}: contains NUL byte`, 400);
  }
  if (!rawPath.startsWith('/')) {
    throw new ContainerFilesError(`${field} must be an absolute path`, 400);
  }

  const normalized = path.posix.normalize(rawPath);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

/** True when `normalizedPath` lexically sits under `/proc`, `/sys`, or `/dev`. */
export function isVirtualFilesystemPath(normalizedPath: string): boolean {
  return VOLUME_TARGET_RESERVED_ROOTS.some((root) =>
    isSameOrAncestorPath(root, normalizedPath),
  );
}

/** Refuses destructive mutations on `/` or virtual kernel filesystems. */
export function assertMutablePath(
  normalizedPath: string,
  action: string,
): void {
  if (normalizedPath === '/') {
    throw new ContainerFilesError(`Cannot ${action} root directory '/'`, 403);
  }
  if (isVirtualFilesystemPath(normalizedPath)) {
    throw new ContainerFilesError(
      `Cannot ${action} virtual filesystem path '${normalizedPath}'`,
      403,
    );
  }
}

/** Reject reserved download paths before asking the engine for their metadata. */
export function assertDownloadablePath(normalizedPath: string): void {
  if (isVirtualFilesystemPath(normalizedPath)) {
    throw new ContainerFilesError(
      `Cannot download virtual filesystem path '${normalizedPath}'`,
      403,
    );
  }
}

/** True when `ancestor` equals `descendant` or is a parent directory of it. */
export function isSameOrAncestorPath(
  ancestor: string,
  descendant: string,
): boolean {
  if (ancestor === '/') return true;
  return descendant === ancestor || descendant.startsWith(`${ancestor}/`);
}
