import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import {
  parseRcloneSizeBytes,
  type RcloneMountConfig,
  type RcloneMountReporter,
  type RcloneNodeErrorReporter,
  type RcloneSpaceReclaimer,
} from './rcloneConfig.js';
import { formatFlushOutcomeError } from './rcloneErrors.js';
import { formatFlushProgress, waitForVfsFlush } from './rcloneFlush.js';
import { removeSidecarResources } from './rcloneSidecar.js';
import type { ActiveRcloneMount } from './rcloneSidecarLayout.js';
import { isSidecarStopped, readSanitizedSidecarLogs } from './rcloneSidecarRecovery.js';
import { buildCloudVolumeNodeError, formatUserFlushError } from './rcloneUserErrors.js';

const FLUSH_LOG_INTERVAL_MS = 5_000;

export type TeardownMountContext = {
  orchestration: ContainerOrchestrationInterface;
  config: RcloneMountConfig;
  stallTimeoutMs: number;
  maxWaitMs: number;
  reclaimSpace?: RcloneSpaceReclaimer;
  report?: RcloneMountReporter;
  reportNodeError?: RcloneNodeErrorReporter;
};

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
