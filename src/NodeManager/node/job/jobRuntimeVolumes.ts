import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import {
  JOB_RUNTIME_CONTAINER_PREFIX,
  RCLONE_CACHE_VOLUME_PREFIX,
} from '@nosana/job-runtime/host';

/** Best-effort removal of any rclone VFS cache volumes left behind if a sidecar crashed. */
export async function removeJobRcloneCacheVolumes(
  orchestration: Pick<ContainerOrchestrationInterface, 'listVolumes' | 'deleteVolume'>,
  jobAddress: string,
): Promise<void> {
  const prefix = `${RCLONE_CACHE_VOLUME_PREFIX}${jobAddress}-`;
  const volumes = await orchestration.listVolumes().catch(() => []);
  const cacheVolumes = volumes
    .map(({ Name }) => Name)
    .filter((name): name is string => Boolean(name?.startsWith(prefix)));
  await Promise.allSettled(
    cacheVolumes.map((volume) => orchestration.deleteVolume(volume)),
  );
}

/**
 * Removes `job-runtime-<jobId>` and `rclone-cache-<jobId>-*` volumes left by
 * jobs whose stop never ran (the node died mid-job). Keeps volumes belonging
 * to `activeJobAddress` so the job starting can resume cleanly.
 */
export async function removeOrphanedJobRuntimeVolumes(
  orchestration: Pick<ContainerOrchestrationInterface, 'listVolumes' | 'deleteVolume'>,
  activeJobAddress: string,
): Promise<void> {
  const keepRuntime = JOB_RUNTIME_CONTAINER_PREFIX + activeJobAddress;
  const keepRclonePrefix = `${RCLONE_CACHE_VOLUME_PREFIX}${activeJobAddress}-`;
  const orphans = (await orchestration.listVolumes())
    .map(({ Name }) => Name)
    .filter(
      (name): name is string =>
        Boolean(name) &&
        ((name.startsWith(JOB_RUNTIME_CONTAINER_PREFIX) && name !== keepRuntime) ||
          (name.startsWith(RCLONE_CACHE_VOLUME_PREFIX) &&
            !name.startsWith(keepRclonePrefix))),
    );
  await Promise.allSettled(
    orphans.map((name) => orchestration.deleteVolume(name)),
  );
}
