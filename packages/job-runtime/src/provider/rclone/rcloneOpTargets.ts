import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  CONTAINER_VOLUMES_ROOT,
  RcloneVolumeConflictError,
  RcloneVolumeLimitError,
  type MountedVolumeOpView,
} from './rcloneConfig.js';
import { isValidVolumeName } from './rcloneVolumeSpec.js';

const MAX_VOLUME_TARGET_LENGTH = 128;

/** Resolved per-op staging attachment for an API hot-mounted volume. */
export type RcloneOpMountTarget = {
  /** Operation ID from `jobDefinition.ops`. */
  id: string;
  /** Safe relative subpath under `/mnt/nosana/volumes` (defaults to volume name). */
  target: string;
  /** Deterministic host directory key (`op-<12-hex>`) under `<hostDir>/volumes/`. */
  opDirKey: string;
  readonly: boolean;
};

/** Bind target materialized inside the privileged rclone sidecar container. */
export type SidecarBindTarget = {
  path: string;
  readonly: boolean;
};

/** Deterministic, traversal-proof directory name for an op's staging root. */
export function opStagingDirKey(opId: string): string {
  const hash = crypto.createHash('sha256').update(opId).digest('hex').slice(0, 12);
  return `op-${hash}`;
}

/**
 * Validates a relative target subpath under `/mnt/nosana/volumes`.
 * Rejects leading/trailing slashes, empty segments, `.`/`..`, and unsafe chars.
 */
export function isValidVolumeTarget(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_VOLUME_TARGET_LENGTH ||
    value.startsWith('/') ||
    value.endsWith('/')
  ) {
    return false;
  }
  const segments = value.split('/');
  return segments.every((segment) => isValidVolumeName(segment));
}

/** Returns true when two relative targets in the same op collide or nest. */
export function targetsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Returns a deterministic `id`-sorted copy of op mount targets. */
export function canonicalizeOpTargets(
  ops: readonly RcloneOpMountTarget[],
): RcloneOpMountTarget[] {
  return [...ops].sort((a, b) => a.id.localeCompare(b.id));
}

/** Finds any `(opId, target)` collision or nesting between two op target lists. */
export function findOverlappingOpTarget(
  existing: readonly RcloneOpMountTarget[],
  incoming: readonly RcloneOpMountTarget[],
): { opId: string; target: string } | undefined {
  for (const next of incoming) {
    for (const current of existing) {
      if (current.id === next.id && targetsOverlap(current.target, next.target)) {
        return { opId: next.id, target: next.target };
      }
    }
  }
  return undefined;
}

/** Serializes op targets into a compact container label value for restart recovery. */
export function serializeOpTargetsLabel(ops: readonly RcloneOpMountTarget[]): string {
  return JSON.stringify(
    canonicalizeOpTargets(ops).map(({ id, target, readonly }) => ({
      id,
      target,
      readonly,
    })),
  );
}

/** Restores op targets from a container label, dropping malformed entries. */
export function parseOpTargetsLabel(raw: string | undefined): RcloneOpMountTarget[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: RcloneOpMountTarget[] = [];
    for (const entry of parsed) {
      const target = parseLabelOpEntry(entry);
      if (target) result.push(target);
    }
    return canonicalizeOpTargets(result);
  } catch {
    return [];
  }
}

function parseLabelOpEntry(entry: unknown): RcloneOpMountTarget | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const { id, target, readonly } = entry as Record<string, unknown>;
  if (typeof id !== 'string' || id.length === 0) return undefined;
  if (!isValidVolumeTarget(target) || typeof readonly !== 'boolean') return undefined;
  return { id, target, opDirKey: opStagingDirKey(id), readonly };
}

/** Projects internal op targets into the public Job API view. */
export function toMountedVolumeOpViews(
  ops: readonly RcloneOpMountTarget[],
): MountedVolumeOpView[] {
  return canonicalizeOpTargets(ops).map(({ id, target, readonly }) => ({
    id,
    target,
    path: path.posix.join(CONTAINER_VOLUMES_ROOT, target),
    readonly,
  }));
}

/** Builds sidecar-internal bind mount paths under `volumesRootInSidecar`. */
export function buildSidecarBindTargets(
  ops: readonly RcloneOpMountTarget[],
  volumesRootInSidecar: string,
): SidecarBindTarget[] {
  return canonicalizeOpTargets(ops).map(({ opDirKey, target, readonly }) => ({
    path: path.posix.join(volumesRootInSidecar, opDirKey, target),
    readonly,
  }));
}

/** Validates per-job hot-volume count cap and checks for `(opId, target)` overlaps. */
export function assertHotVolumeReservation(params: {
  key: string;
  volumeName: string;
  incomingOps: readonly RcloneOpMountTarget[];
  maxHotVolumes: number;
  existingEntries: Iterable<{ key: string; ops: readonly RcloneOpMountTarget[] }>;
}): void {
  const apiKeys = new Set<string>();
  const otherOps: RcloneOpMountTarget[] = [];
  for (const entry of params.existingEntries) {
    apiKeys.add(entry.key);
    if (entry.key !== params.key) otherOps.push(...entry.ops);
  }
  if (!apiKeys.has(params.key) && apiKeys.size >= params.maxHotVolumes) {
    throw new RcloneVolumeLimitError(params.maxHotVolumes);
  }
  const overlap = findOverlappingOpTarget(otherOps, params.incomingOps);
  if (overlap) {
    throw new RcloneVolumeConflictError(
      params.volumeName,
      `Operation "${overlap.opId}" already has a mounted volume overlapping target "${overlap.target}"`,
    );
  }
}

/**
 * Removes empty intermediate parent directories created for nested targets
 * (e.g. `models/v2`), stopping strictly below `opStagingRoot` so the running
 * op container's staging mountpoint itself is never deleted.
 */
export async function pruneEmptyTargetParents(
  localTargetPath: string,
  opStagingRoot: string,
): Promise<void> {
  const root = path.resolve(opStagingRoot);
  let current = path.dirname(path.resolve(localTargetPath));
  while (current !== root && current.startsWith(`${root}${path.sep}`)) {
    try {
      await fs.rmdir(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}
