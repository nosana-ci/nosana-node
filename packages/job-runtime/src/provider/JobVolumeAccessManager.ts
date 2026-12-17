import type {
  JobVolumesPort,
  MountVolumeOpContext,
  MountVolumeResult,
  MountedVolumeView,
  UnmountVolumeResult,
} from '../api/types.js';
import {
  CONTAINER_VOLUMES_ROOT,
  RclonePermanentMountError,
  RcloneShuttingDownError,
  RcloneStagingUnsupportedError,
  RcloneVolumeConflictError,
  RcloneVolumeLimitError,
  RcloneVolumeNotFoundError,
  type RcloneNodeErrorReporter,
} from './rclone/rcloneConfig.js';
import type { RcloneMountManager } from './rclone/RcloneMountManager.js';
import {
  canonicalizeOpTargets,
  isValidVolumeTarget,
  opStagingDirKey,
  type RcloneOpMountTarget,
} from './rclone/rcloneOpTargets.js';
import { buildCloudVolumeNodeError } from './rclone/rcloneUserErrors.js';
import {
  isValidVolumeName,
  parseS3VolumeSpec,
  type ParseS3VolumeOptions,
  type S3RcloneSpec,
} from './rclone/rcloneVolumeSpec.js';

export type JobVolumeAccessOptions = ParseS3VolumeOptions & {
  reportNodeError?: RcloneNodeErrorReporter;
};

/** Error carrying an HTTP status for the `/volumes` job API routes. */
export class JobVolumeAccessError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'JobVolumeAccessError';
  }
}

/**
 * Adapts `RcloneMountManager` to the Job API's `JobVolumesPort`, using the exact
 * same S3 volume validation and rclone mount/teardown lifecycle as preloaded
 * job-definition volumes.
 */
export class JobVolumeAccessManager implements JobVolumesPort {
  constructor(
    private readonly rcloneMounts: Pick<
      RcloneMountManager,
      'mountVolume' | 'listMounts' | 'unmountVolume'
    >,
    private readonly options: JobVolumeAccessOptions = {},
  ) {}

  public async mount(
    rawRequest: unknown,
    opContext?: MountVolumeOpContext,
  ): Promise<MountVolumeResult> {
    const spec = this.parseMountRequest(rawRequest, opContext);
    try {
      const outcome = await this.rcloneMounts.mountVolume(spec, { source: 'api' });
      return { volume: outcome.volume, alreadyMounted: outcome.alreadyMounted };
    } catch (error) {
      throw mapVolumeError(error, 'Failed to mount cloud volume');
    }
  }

  public async list(): Promise<MountedVolumeView[]> {
    try {
      return await this.rcloneMounts.listMounts();
    } catch (error) {
      throw mapVolumeError(error, 'Failed to list mounted cloud volumes');
    }
  }

  public async unmount(name: string): Promise<UnmountVolumeResult> {
    if (!isValidVolumeName(name)) {
      throw new JobVolumeAccessError('Invalid volume name', 400);
    }
    try {
      return await this.rcloneMounts.unmountVolume(name);
    } catch (error) {
      throw mapVolumeError(error, 'Failed to unmount cloud volume');
    }
  }

  private parseMountRequest(
    raw: unknown,
    opContext?: MountVolumeOpContext,
  ): S3RcloneSpec {
    if (!isPlainObject(raw)) {
      throw new JobVolumeAccessError('Volume request body must be a JSON object', 400);
    }
    if (!isValidVolumeName(raw.name)) {
      throw new JobVolumeAccessError(
        'Invalid volume name: must be 1-63 chars starting with an alphanumeric character and containing only letters, digits, "_", ".", or "-"',
        400,
      );
    }
    const spec = this.parseVolumeDefinition(raw.name, raw.volume);
    const ops = parseOpTargets(raw.ops, raw.name, opContext);
    const allReadonly = ops.every((op) => op.readonly);
    return {
      ...spec,
      ...(allReadonly ? { readonly: true } : {}),
      ops,
    };
  }

  private parseVolumeDefinition(name: string, rawVolume: unknown): S3RcloneSpec {
    if (!isPlainObject(rawVolume)) {
      throw new JobVolumeAccessError('Volume definition must be a JSON object', 400);
    }
    if (rawVolume.type !== 's3') {
      throw new JobVolumeAccessError(
        'Unsupported volume type: dynamic mounting currently supports type "s3"',
        400,
      );
    }
    const spec = parseS3VolumeSpec(name, rawVolume, this.options);
    if (!spec) {
      void this.options.reportNodeError?.(
        buildCloudVolumeNodeError({
          errorType: 'cloudVolumeConfig',
          errorName: 'InvalidCloudVolumeConfig',
          message: `API cloud volume "${name}" rejected by S3 config/endpoint validation (allowPrivateEndpoints=${this.options.allowPrivateEndpoints === true})`,
        }),
      );
      throw new JobVolumeAccessError(
        `Cloud volume "${name}" has an invalid or disallowed S3 configuration`,
        400,
      );
    }
    return spec;
  }
}

function parseOpTargets(
  rawOps: unknown,
  defaultTarget: string,
  opContext?: MountVolumeOpContext,
): RcloneOpMountTarget[] {
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    throw new JobVolumeAccessError('ops must be a non-empty array of op mount targets', 400);
  }
  const seen = new Set<string>();
  const parsed: RcloneOpMountTarget[] = [];
  for (const entry of rawOps) {
    const target = parseSingleOpTarget(entry, defaultTarget, opContext);
    if (seen.has(target.id)) {
      throw new JobVolumeAccessError(`Duplicate operation "${target.id}" in ops`, 400);
    }
    seen.add(target.id);
    parsed.push(target);
  }
  return canonicalizeOpTargets(parsed);
}

function parseSingleOpTarget(
  entry: unknown,
  defaultTarget: string,
  opContext?: MountVolumeOpContext,
): RcloneOpMountTarget {
  if (!isPlainObject(entry)) {
    throw new JobVolumeAccessError('Each entry in ops must be a JSON object', 400);
  }
  if (typeof entry.id !== 'string' || entry.id.trim().length === 0) {
    throw new JobVolumeAccessError('Each op entry must specify a non-empty string id', 400);
  }
  assertOpEligible(entry.id, opContext);
  if (entry.readonly !== undefined && typeof entry.readonly !== 'boolean') {
    throw new JobVolumeAccessError(`Invalid readonly flag for operation "${entry.id}"`, 400);
  }
  const target = entry.target ?? defaultTarget;
  if (!isValidVolumeTarget(target)) {
    throw new JobVolumeAccessError(
      `Invalid target for operation "${entry.id}": must be a relative path under ${CONTAINER_VOLUMES_ROOT} (e.g. "${defaultTarget}")`,
      400,
    );
  }
  return {
    id: entry.id,
    target,
    opDirKey: opStagingDirKey(entry.id),
    readonly: entry.readonly === true,
  };
}

function assertOpEligible(opId: string, opContext?: MountVolumeOpContext): void {
  if (!opContext) return;
  if (opContext.stagingSkippedOpIds?.has(opId)) {
    throw new JobVolumeAccessError(
      `Operation "${opId}" explicitly mounts "${CONTAINER_VOLUMES_ROOT}" and cannot receive dynamic volumes`,
      400,
    );
  }
  if (!opContext.validOpIds.has(opId)) {
    throw new JobVolumeAccessError(`Unknown operation "${opId}"`, 400);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapVolumeError(error: unknown, fallbackMessage: string): JobVolumeAccessError {
  if (error instanceof JobVolumeAccessError) return error;
  if (error instanceof RcloneStagingUnsupportedError) {
    return new JobVolumeAccessError(error.message, 501);
  }
  if (
    error instanceof RcloneVolumeConflictError ||
    error instanceof RcloneShuttingDownError
  ) {
    return new JobVolumeAccessError(error.message, 409);
  }
  if (error instanceof RcloneVolumeNotFoundError) {
    return new JobVolumeAccessError(error.message, 404);
  }
  if (error instanceof RcloneVolumeLimitError) {
    return new JobVolumeAccessError(error.message, 429);
  }
  if (error instanceof RclonePermanentMountError) {
    return new JobVolumeAccessError(error.message, 422);
  }
  return new JobVolumeAccessError(
    error instanceof Error ? error.message : fallbackMessage,
    502,
  );
}
