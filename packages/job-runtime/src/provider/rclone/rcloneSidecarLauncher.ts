import { describeError, OperationError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { abortable, abortError, sleep } from '../../utils/abort.js';
import {
  parseRcloneSizeBytes,
  RclonePermanentMountError,
  RcloneShuttingDownError,
  RcloneVolumeConflictError,
  type RcloneMountConfig,
  type RcloneMountReporter,
  type RcloneNodeErrorReporter,
  type RcloneSpaceReclaimer,
  type VolumeMountSource,
} from './rcloneConfig.js';
import { classifyRcloneError, sanitizeRcloneText } from './rcloneErrors.js';
import type { VerifyMountPropagationFn } from './rcloneMountProbe.js';
import { launchAndVerifySidecar } from './rcloneSidecar.js';
import {
  buildSidecarLayout,
  createRcAuth,
  type ActiveRcloneMount,
} from './rcloneSidecarLayout.js';
import {
  discoverUntrackedSidecars,
  tryAdoptRunningSidecar,
} from './rcloneSidecarRecovery.js';
import {
  buildCloudVolumeNodeError,
  formatUserMountError,
  formatUserMountRetryReason,
} from './rcloneUserErrors.js';
import type { S3RcloneSpec } from './rcloneVolumeSpec.js';

const READY_TIMEOUT_MS = 30_000;
const DEFAULT_MOUNT_RETRY_ATTEMPTS = 3;
const DEFAULT_MOUNT_RETRY_BASE_DELAY_MS = 1_000;

export type SidecarLaunchContext = {
  orchestration: ContainerOrchestrationInterface;
  pullImage: (image: string, options?: { controller?: AbortController }) => Promise<void>;
  jobId: string;
  hostDir: string;
  config: RcloneMountConfig;
  managerAbort: AbortController;
  mountRetryAttempts: number;
  mountRetryBaseDelayMs: number;
  reclaimSpace?: RcloneSpaceReclaimer;
  report?: RcloneMountReporter;
  reportNodeError?: RcloneNodeErrorReporter;
  verifyMountPropagation?: VerifyMountPropagationFn;
};

/** Builds a `SidecarLaunchContext` with default retry counts and backoff. */
export function buildLaunchContext(
  orchestration: ContainerOrchestrationInterface,
  pullImage: SidecarLaunchContext['pullImage'],
  managerAbort: AbortController,
  options: Omit<
    SidecarLaunchContext,
    'orchestration' | 'pullImage' | 'managerAbort' | 'mountRetryAttempts' | 'mountRetryBaseDelayMs'
  > & { mountRetryAttempts?: number; mountRetryBaseDelayMs?: number },
): SidecarLaunchContext {
  return {
    ...options,
    orchestration,
    pullImage,
    managerAbort,
    mountRetryAttempts: options.mountRetryAttempts ?? DEFAULT_MOUNT_RETRY_ATTEMPTS,
    mountRetryBaseDelayMs: options.mountRetryBaseDelayMs ?? DEFAULT_MOUNT_RETRY_BASE_DELAY_MS,
  };
}

/** Adopts an existing matching sidecar, rejects conflicting untracked sidecars, or launches a new one. */
export async function resolveOrStartSidecar(
  ctx: SidecarLaunchContext,
  params: {
    mountId: string;
    spec: S3RcloneSpec;
    source: VolumeMountSource;
    trackedKeys: ReadonlySet<string>;
    knownSecrets: readonly string[];
  },
): Promise<ActiveRcloneMount> {
  const { mountId, spec, source, trackedKeys, knownSecrets } = params;
  const layout = buildSidecarLayout({
    jobId: ctx.jobId,
    hostDir: ctx.hostDir,
    mountId,
    volumeName: spec.volumeName,
    secrets: [spec.accessKeyId, spec.secretAccessKey],
    readonly: spec.readonly,
    source,
    ops: spec.ops,
  });
  const adopted = await tryAdoptRunningSidecar(ctx.orchestration, layout);
  if (adopted) {
    ctx.report?.('info', `Reconnected to cloud volume "${spec.volumeName}"`);
    return adopted;
  }

  if (source === 'api') {
    const untracked = await discoverUntrackedSidecars(
      ctx.orchestration,
      ctx.jobId,
      ctx.hostDir,
      trackedKeys,
      knownSecrets,
    );
    const conflict = untracked.find(
      (candidate) =>
        candidate.source === 'api' &&
        candidate.volumeName === spec.volumeName &&
        candidate.mountId !== mountId,
    );
    if (conflict) throw new RcloneVolumeConflictError(spec.volumeName);
  }

  ctx.report?.('process', `Mounting cloud volume "${spec.volumeName}"`);
  const mount = await startSidecarWithRetries(ctx, mountId, spec, source);
  ctx.report?.('success', `Mounted cloud volume "${spec.volumeName}"`);
  return mount;
}

/** Launches an rclone sidecar with bounded retries and reactive out-of-space reclamation. */
export async function startSidecarWithRetries(
  ctx: SidecarLaunchContext,
  mountId: string,
  spec: S3RcloneSpec,
  source: VolumeMountSource,
): Promise<ActiveRcloneMount> {
  const secrets = [spec.accessKeyId, spec.secretAccessKey];
  let lastError: unknown;

  for (let attempt = 1; attempt <= ctx.mountRetryAttempts; attempt++) {
    try {
      return await startSidecarAttempt(ctx, mountId, spec, source);
    } catch (error) {
      lastError = error;
      if (ctx.managerAbort.signal.aborted) throw error;

      const kind = classifyRcloneError(error);
      if (kind === 'permanent' || attempt >= ctx.mountRetryAttempts) throw error;
      await prepareRetry(ctx, { volumeName: spec.volumeName, kind, attempt, error, secrets });
    }
  }
  throw lastError;
}

/** Reports sanitized raw mount diagnostics to the node and wraps a user-facing error. */
export function wrapMountError(
  ctx: Pick<SidecarLaunchContext, 'report' | 'reportNodeError'>,
  spec: S3RcloneSpec,
  error: unknown,
  source: VolumeMountSource = 'job-definition',
): unknown {
  const secrets = [spec.accessKeyId, spec.secretAccessKey];
  const rawMessage = sanitizeRcloneText(describeError(error), secrets);
  void ctx.reportNodeError?.(
    buildCloudVolumeNodeError({
      errorType: 'cloudVolumeMount',
      errorName: error instanceof Error ? error.name : 'CloudVolumeMountError',
      message: `Failed to mount cloud volume "${spec.volumeName}"`,
      error,
      secrets,
    }),
  );
  const userMessage = formatUserMountError(spec.volumeName, rawMessage);
  if (source === 'api') {
    if (classifyRcloneError(error) === 'permanent') {
      return new RclonePermanentMountError(userMessage);
    }
    return new Error(userMessage);
  }
  ctx.report?.('error', userMessage);
  return OperationError.wrap(new Error(userMessage), 'resource-error');
}

/** Awaits a sidecar mount promise with caller abort handling and sanitized error wrapping. */
export async function awaitMountWithAbort(
  ctx: Pick<SidecarLaunchContext, 'report' | 'reportNodeError'>,
  promise: Promise<ActiveRcloneMount>,
  spec: S3RcloneSpec,
  source: VolumeMountSource,
  controller?: AbortController,
): Promise<ActiveRcloneMount> {
  try {
    return controller ? await abortable(promise, controller.signal) : await promise;
  } catch (error) {
    if (controller?.signal.aborted) throw abortError(controller.signal);
    if (error instanceof RcloneVolumeConflictError || error instanceof RcloneShuttingDownError) {
      throw error;
    }
    throw wrapMountError(ctx, spec, error, source);
  }
}

async function prepareRetry(
  ctx: SidecarLaunchContext,
  context: {
    volumeName: string;
    kind: 'out_of_space' | 'transient';
    attempt: number;
    error: unknown;
    secrets: readonly string[];
  },
): Promise<void> {
  const { volumeName, kind, attempt, error, secrets } = context;
  const rawReason = sanitizeRcloneText(describeError(error), secrets);
  void ctx.reportNodeError?.(
    buildCloudVolumeNodeError({
      errorType: 'cloudVolumeMount',
      errorName: 'CloudVolumeMountRetry',
      message: `Mount attempt ${attempt}/${ctx.mountRetryAttempts} failed for cloud volume "${volumeName}"`,
      error,
      secrets,
    }),
  );
  const userReason = formatUserMountRetryReason(rawReason);
  ctx.report?.(
    'info',
    `Mount attempt ${attempt}/${ctx.mountRetryAttempts} for cloud volume "${volumeName}" failed (${userReason}); retrying`,
  );
  if (kind === 'out_of_space' && ctx.reclaimSpace) {
    await ctx.reclaimSpace({ forceEvictOne: true }).catch(() => undefined);
  }
  const delayMs = ctx.mountRetryBaseDelayMs * 2 ** (attempt - 1);
  if (delayMs > 0) await sleep(delayMs, ctx.managerAbort.signal);
}

async function startSidecarAttempt(
  ctx: SidecarLaunchContext,
  mountId: string,
  spec: S3RcloneSpec,
  source: VolumeMountSource,
): Promise<ActiveRcloneMount> {
  if (ctx.managerAbort.signal.aborted) throw abortError(ctx.managerAbort.signal);

  await reclaimBeforeMount(ctx);
  await ctx.pullImage(ctx.config.image, { controller: ctx.managerAbort });
  if (ctx.config.allowPrivateEndpoints) {
    await ctx.orchestration.createNetwork('NOSANA_GATEWAY', ctx.managerAbort);
  }

  const rcAuth = createRcAuth();
  const secrets = [spec.accessKeyId, spec.secretAccessKey, rcAuth.pass];
  const layout = buildSidecarLayout({
    jobId: ctx.jobId,
    hostDir: ctx.hostDir,
    mountId,
    volumeName: spec.volumeName,
    secrets,
    readonly: spec.readonly,
    source,
    ops: spec.ops,
  });
  return launchAndVerifySidecar({
    orchestration: ctx.orchestration,
    jobId: ctx.jobId,
    mountId,
    spec,
    config: ctx.config,
    layout,
    rcAuth,
    readyTimeoutMs: READY_TIMEOUT_MS,
    controller: ctx.managerAbort,
    source,
    verifyMountPropagation: ctx.verifyMountPropagation,
  });
}

async function reclaimBeforeMount(ctx: SidecarLaunchContext): Promise<void> {
  if (!ctx.reclaimSpace) return;
  const neededBytes = parseRcloneSizeBytes(ctx.config.cacheMaxSize);
  await ctx.reclaimSpace({ neededBytes }).catch((error) => {
    console.warn(`Proactive disk reclamation before rclone mount failed: ${describeError(error)}`);
  });
}
