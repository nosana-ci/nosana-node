import path from 'node:path';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { safeRemoveMountTree } from '../../host/safeRemoveMountTree.js';
import {
  parseRcloneSizeBytes,
  STAGING_VOLUMES_DIR,
  type RcloneMountConfig,
  type RcloneMountReporter,
  type RcloneNodeErrorReporter,
  type RcloneSpaceReclaimer,
  type RcloneUnmountReport,
} from './rcloneConfig.js';
import { formatFlushOutcomeError } from './rcloneErrors.js';
import { formatFlushProgress, waitForVfsFlush } from './rcloneFlush.js';
import { removeSidecarResources } from './rcloneSidecar.js';
import type { ActiveRcloneMount } from './rcloneSidecarLayout.js';
import {
  discoverUntrackedSidecars,
  isSidecarStopped,
  readSanitizedSidecarLogs,
  sweepOrphanedSidecars,
} from './rcloneSidecarRecovery.js';
import { buildCloudVolumeNodeError, formatUserFlushError } from './rcloneUserErrors.js';

const FLUSH_LOG_INTERVAL_MS = 5_000;
const DEFAULT_FLUSH_STALL_TIMEOUT_MS = 60_000;
const DEFAULT_FLUSH_MAX_WAIT_MS = 30 * 60_000;

export type TeardownMountContext = {
  orchestration: ContainerOrchestrationInterface;
  config: RcloneMountConfig;
  stallTimeoutMs: number;
  maxWaitMs: number;
  reclaimSpace?: RcloneSpaceReclaimer;
  report?: RcloneMountReporter;
  reportNodeError?: RcloneNodeErrorReporter;
};

/** Builds a `TeardownMountContext` with default stall/max flush timeouts. */
export function buildTeardownContext(
  orchestration: ContainerOrchestrationInterface,
  options: {
    config: RcloneMountConfig;
    flushStallTimeoutMs?: number;
    flushMaxWaitMs?: number;
    reclaimSpace?: RcloneSpaceReclaimer;
    report?: RcloneMountReporter;
    reportNodeError?: RcloneNodeErrorReporter;
  },
): TeardownMountContext {
  return {
    orchestration,
    config: options.config,
    stallTimeoutMs: options.flushStallTimeoutMs ?? DEFAULT_FLUSH_STALL_TIMEOUT_MS,
    maxWaitMs: options.flushMaxWaitMs ?? DEFAULT_FLUSH_MAX_WAIT_MS,
    reclaimSpace: options.reclaimSpace,
    report: options.report,
    reportNodeError: options.reportNodeError,
  };
}

/**
 * Flushes a single rclone mount's VFS writeback queue, enriches any failure
 * with sanitized container logs, reports live lifecycle status, and safely
 * tears down its container, cache volume, and host directory.
 */
export async function teardownRcloneMount(
  mount: ActiveRcloneMount,
  ctx: TeardownMountContext,
): Promise<string | undefined> {
  ctx.report?.('process', `Flushing cloud volume "${mount.volumeName}"`);
  let lastLogAt = 0;

  const result = await waitForVfsFlush(mount.localRcSocket, {
    stallTimeoutMs: ctx.stallTimeoutMs,
    maxWaitMs: ctx.maxWaitMs,
    auth: mount.rcAuth,
    isAlive: async () => !(await isSidecarStopped(ctx.orchestration, mount.containerName)),
    onOutOfSpace: ctx.reclaimSpace
      ? async () => {
          await ctx.reclaimSpace?.({
            neededBytes: parseRcloneSizeBytes(ctx.config.cacheMaxSize),
          });
        }
      : undefined,
    onProgress: (progress) => {
      const now = Date.now();
      if (now - lastLogAt >= FLUSH_LOG_INTERVAL_MS) {
        lastLogAt = now;
        ctx.report?.('info', formatFlushProgress(mount.volumeName, progress));
      }
    },
  });

  const enriched = await enrichFlushResult(ctx.orchestration, mount, result);
  const rawDiagnostic = formatFlushOutcomeError(mount.volumeName, enriched, mount.secrets);
  const userMessage = formatUserFlushError(mount.volumeName, enriched, mount.secrets);
  if (rawDiagnostic) {
    void ctx.reportNodeError?.(
      buildCloudVolumeNodeError({
        errorType: 'cloudVolumeFlush',
        errorName: 'CloudVolumeFlushError',
        message: rawDiagnostic,
        secrets: mount.secrets,
      }),
    );
  }
  if (userMessage) {
    ctx.report?.('error', userMessage);
  } else {
    ctx.report?.('success', `Flushed cloud volume "${mount.volumeName}"`);
  }

  await removeSidecarResources(ctx.orchestration, mount);
  return userMessage;
}

/** Collects user-readable teardown errors while forwarding raw failures to host-manager. */
export function collectTeardownErrors(
  settled: PromiseSettledResult<string | undefined>[],
  secrets: readonly string[],
  reportNodeError?: RcloneNodeErrorReporter,
): string[] {
  const errors: string[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled' && outcome.value) {
      errors.push(outcome.value);
    } else if (outcome.status === 'rejected') {
      void reportNodeError?.(
        buildCloudVolumeNodeError({
          errorType: 'cloudVolumeTeardown',
          errorName: outcome.reason instanceof Error ? outcome.reason.name : 'CloudVolumeTeardownError',
          message: 'Cloud volume teardown failed',
          error: outcome.reason,
          secrets,
        }),
      );
      errors.push('Cloud volume sync failed during job cleanup.');
    }
  }
  return errors;
}

/**
 * Discovers any untracked sidecars, flushes and tears down every active and
 * recovered mount, sweeps orphaned containers, and safely removes staging/rclone dirs.
 */
export async function teardownAllRcloneMounts(params: {
  jobId: string;
  hostDir: string;
  mounts: readonly ActiveRcloneMount[];
  trackedKeys: ReadonlySet<string>;
  knownSecrets: readonly string[];
  ctx: TeardownMountContext;
}): Promise<RcloneUnmountReport> {
  const { jobId, hostDir, mounts, trackedKeys, ctx } = params;
  const recovered = await discoverUntrackedSidecars(
    ctx.orchestration,
    jobId,
    hostDir,
    trackedKeys,
    params.knownSecrets,
  );
  const secrets = new Set<string>(params.knownSecrets);
  for (const mount of recovered) {
    for (const s of mount.secrets) if (s) secrets.add(s);
  }
  const allSecrets = [...secrets];

  const settled = await Promise.allSettled(
    [...mounts, ...recovered].map((mount) => teardownRcloneMount(mount, ctx)),
  );
  const errors = collectTeardownErrors(settled, allSecrets, ctx.reportNodeError);

  await sweepOrphanedSidecars(ctx.orchestration, jobId);
  await safeRemoveMountTree(path.join(hostDir, STAGING_VOLUMES_DIR), {
    allowLazyUnmount: true,
  });
  await safeRemoveMountTree(path.join(hostDir, 'rclone'), {
    allowLazyUnmount: true,
  });
  return { errors };
}

async function enrichFlushResult(
  orchestration: ContainerOrchestrationInterface,
  mount: ActiveRcloneMount,
  result: Awaited<ReturnType<typeof waitForVfsFlush>>,
) {
  if (result.flushed || result.lastError) return result;
  const tail = await readSanitizedSidecarLogs(
    orchestration,
    mount.containerName,
    mount.secrets,
  );
  return tail ? { ...result, lastError: tail } : result;
}
