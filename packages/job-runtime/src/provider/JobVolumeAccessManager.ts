import { isValidVolumeTarget, volumeTargetProblem, volumeTargetsOverlap } from '@nosana/types';

import type {
  JobVolumesPort,
  MountVolumeOpContext,
  MountVolumeResult,
  MountedVolumeView,
  UnmountVolumeResult,
} from '../api/types.js';
import {
  CloudVolumeLimitError,
  LiveVolumeChangesUnsupportedError,
  type JobCloudVolumes,
} from './cloudVolumes/JobCloudVolumes.js';
import type { OpVolumeTarget } from './cloudVolumes/volumeAttachments.js';
import {
  RclonePermanentMountError,
  RcloneShuttingDownError,
  RcloneVolumeConflictError,
  RcloneVolumeNotFoundError,
  type RcloneNodeErrorReporter,
} from './rclone/rcloneConfig.js';
import { buildCloudVolumeNodeError } from './rclone/rcloneUserErrors.js';
import {
  isValidVolumeName,
  parseS3VolumeSpec,
  type ParseS3VolumeOptions,
  type S3RcloneSpec,
} from './rclone/rcloneVolumeSpec.js';
import { VolumeBindTargetError } from './volumeBinds/ContainerVolumeBinds.js';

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
 * Adapts `JobCloudVolumes` to the Job API's `JobVolumesPort`: checks each
 * request, with the same S3 validation as job-definition volumes, and answers
 * each outcome with its HTTP status.
 */
export class JobVolumeAccessManager implements JobVolumesPort {
  constructor(
    private readonly volumes: Pick<JobCloudVolumes, 'mountLive' | 'unmountLive' | 'list'>,
    private readonly options: JobVolumeAccessOptions = {},
  ) {}

  public async mount(
    rawRequest: unknown,
    opContext: MountVolumeOpContext,
  ): Promise<MountVolumeResult> {
    const { spec, targets } = this.parseMountRequest(rawRequest, opContext);
    try {
      return await this.volumes.mountLive(spec, targets);
    } catch (error) {
      throw mapVolumeError(error, 'Failed to mount cloud volume');
    }
  }

  public async list(): Promise<MountedVolumeView[]> {
    try {
      return await this.volumes.list();
    } catch (error) {
      throw mapVolumeError(error, 'Failed to list mounted cloud volumes');
    }
  }

  public async unmount(name: string): Promise<UnmountVolumeResult> {
    if (!isValidVolumeName(name)) {
      throw new JobVolumeAccessError('Invalid volume name', 400);
    }
    try {
      return await this.volumes.unmountLive(name);
    } catch (error) {
      throw mapVolumeError(error, 'Failed to unmount cloud volume');
    }
  }

  private parseMountRequest(
    raw: unknown,
    opContext: MountVolumeOpContext,
  ): { spec: S3RcloneSpec; targets: OpVolumeTarget[] } {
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
    const targets = parseOpTargets(raw.ops, opContext);
    assertClearOfDefinitionVolumes(raw.name, targets, opContext);
    return { spec, targets };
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
  opContext: MountVolumeOpContext,
): OpVolumeTarget[] {
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    throw new JobVolumeAccessError('ops must be a non-empty array of op mount targets', 400);
  }
  const seen = new Set<string>();
  const parsed: OpVolumeTarget[] = [];
  for (const entry of rawOps) {
    const target = parseSingleOpTarget(entry, opContext);
    if (seen.has(target.opId)) {
      throw new JobVolumeAccessError(`Duplicate operation "${target.opId}" in ops`, 400);
    }
    seen.add(target.opId);
    parsed.push(target);
  }
  return parsed;
}

function parseSingleOpTarget(
  entry: unknown,
  opContext: MountVolumeOpContext,
): OpVolumeTarget {
  if (!isPlainObject(entry)) {
    throw new JobVolumeAccessError('Each entry in ops must be a JSON object', 400);
  }
  if (typeof entry.id !== 'string' || entry.id.trim().length === 0) {
    throw new JobVolumeAccessError('Each op entry must specify a non-empty string id', 400);
  }
  if (!opContext.opVolumes.has(entry.id)) {
    throw new JobVolumeAccessError(`Unknown operation "${entry.id}"`, 400);
  }
  if (entry.readonly !== undefined && typeof entry.readonly !== 'boolean') {
    throw new JobVolumeAccessError(`Invalid readonly flag for operation "${entry.id}"`, 400);
  }
  const target = entry.target;
  if (!isValidVolumeTarget(target)) {
    throw new JobVolumeAccessError(
      `Invalid target for operation "${entry.id}": ${volumeTargetProblem(target)}`,
      400,
    );
  }
  return { opId: entry.id, target, readonly: entry.readonly === true };
}

/**
 * Refuses a target on, over or under where the op's definition mounts another
 * volume, a local volume of the same name included: only the definition's own
 * mount of this cloud volume is the same volume.
 */
function assertClearOfDefinitionVolumes(
  volumeName: string,
  targets: readonly OpVolumeTarget[],
  opContext: MountVolumeOpContext,
): void {
  for (const { opId, target } of targets) {
    const clash = opContext.opVolumes
      .get(opId)
      ?.find(({ name, dest, cloud }) => !(cloud && name === volumeName) && volumeTargetsOverlap(dest, target));
    if (clash) {
      throw new JobVolumeAccessError(
        `Operation "${opId}" already mounts volume "${clash.name}" at ${clash.dest}, which overlaps ${target}`,
        409,
      );
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapVolumeError(error: unknown, fallbackMessage: string): JobVolumeAccessError {
  if (error instanceof JobVolumeAccessError) return error;
  if (error instanceof LiveVolumeChangesUnsupportedError) {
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
  if (error instanceof CloudVolumeLimitError) {
    return new JobVolumeAccessError(error.message, 429);
  }
  if (error instanceof RclonePermanentMountError || error instanceof VolumeBindTargetError) {
    return new JobVolumeAccessError(error.message, 422);
  }
  return new JobVolumeAccessError(
    error instanceof Error ? error.message : fallbackMessage,
    502,
  );
}
