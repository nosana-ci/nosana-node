import type {
  JobVolumesPort,
  MountVolumeResult,
  MountedVolumeView,
  UnmountVolumeResult,
} from '../api/types.js';
import {
  CONTAINER_VOLUMES_ROOT,
  RclonePermanentMountError,
  RcloneShuttingDownError,
  RcloneStagingUnsupportedError,
  RcloneVolumeBusyError,
  RcloneVolumeConflictError,
  RcloneVolumeLimitError,
  RcloneVolumeNotFoundError,
  type RcloneNodeErrorReporter,
} from './rclone/rcloneConfig.js';
import type { RcloneMountManager } from './rclone/RcloneMountManager.js';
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
  public readonly volumesRoot = CONTAINER_VOLUMES_ROOT;

  constructor(
    private readonly rcloneMounts: Pick<
      RcloneMountManager,
      'mountVolume' | 'listMounts' | 'unmountVolume'
    >,
    private readonly options: JobVolumeAccessOptions = {},
  ) {}

  public async mount(rawRequest: unknown): Promise<MountVolumeResult> {
    const spec = this.parseMountRequest(rawRequest);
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

  public async unmount(
    name: string,
    options?: { force?: boolean },
  ): Promise<UnmountVolumeResult> {
    if (!isValidVolumeName(name)) {
      throw new JobVolumeAccessError('Invalid volume name', 400);
    }
    try {
      return await this.rcloneMounts.unmountVolume(name, options);
    } catch (error) {
      throw mapVolumeError(error, 'Failed to unmount cloud volume');
    }
  }

  private parseMountRequest(raw: unknown): S3RcloneSpec {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new JobVolumeAccessError('Volume request body must be a JSON object', 400);
    }
    const body = raw as Record<string, unknown>;
    if (!isValidVolumeName(body.name)) {
      throw new JobVolumeAccessError(
        'Invalid volume name: must be 1-63 chars starting with an alphanumeric character and containing only letters, digits, "_", ".", or "-"',
        400,
      );
    }
    if (body.readonly !== undefined && typeof body.readonly !== 'boolean') {
      throw new JobVolumeAccessError('Volume readonly flag must be a boolean', 400);
    }
    if (body.type !== 's3') {
      throw new JobVolumeAccessError(
        'Unsupported volume type: dynamic mounting currently supports type "s3"',
        400,
      );
    }

    const spec = parseS3VolumeSpec(body.name, body, this.options);
    if (!spec) {
      void this.options.reportNodeError?.(
        buildCloudVolumeNodeError({
          errorType: 'cloudVolumeConfig',
          errorName: 'InvalidCloudVolumeConfig',
          message: `API cloud volume "${body.name}" rejected by S3 config/endpoint validation (allowPrivateEndpoints=${this.options.allowPrivateEndpoints === true})`,
        }),
      );
      throw new JobVolumeAccessError(
        `Cloud volume "${body.name}" has an invalid or disallowed S3 configuration`,
        400,
      );
    }
    return body.readonly === true ? { ...spec, readonly: true } : spec;
  }
}

function mapVolumeError(error: unknown, fallbackMessage: string): JobVolumeAccessError {
  if (error instanceof JobVolumeAccessError) return error;
  if (error instanceof RcloneStagingUnsupportedError) {
    return new JobVolumeAccessError(error.message, 501);
  }
  if (
    error instanceof RcloneVolumeConflictError ||
    error instanceof RcloneVolumeBusyError ||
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
