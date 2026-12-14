import type { JobDefinition, OperationArgsMap } from '@nosana/kit';
import { describeError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { jobVolumeName } from '../provider/JobVolumes.js';
import type { RcloneUnmountReport } from '../provider/rclone/rcloneConfig.js';
import {
  getLocalDeclaredVolumeNames,
  isCloudVolume,
} from '../provider/rclone/rcloneVolumeSpec.js';

interface CollectedJobResources {
  volumes: Set<string>;
  privateImages: Set<string>;
}

export type CleanupJobResourcesResult = {
  /** Sanitized cloud-volume flush/teardown errors to surface in job results. */
  volumeErrors: string[];
};

/** Records cloud-volume cleanup errors onto the flow state without changing its status. */
export function recordVolumeCleanupErrors(
  store: { getFlow(id: string): unknown; updateflowStateError(id: string, update: { error: unknown }): void },
  jobId: string,
  volumeErrors: readonly string[],
): void {
  if (volumeErrors.length === 0 || !store.getFlow(jobId)) return;
  for (const error of volumeErrors) {
    store.updateflowStateError(jobId, { error });
  }
}

/** Runs end-of-job resource cleanup and records any cloud-volume flush errors on the flow. */
export async function finishJobCleanup(
  orchestration: Pick<
    ContainerOrchestrationInterface,
    'hasVolume' | 'deleteVolume' | 'deleteImage'
  >,
  jobId: string,
  store: {
    getJobDefinitions(id: string): JobDefinition[];
    getFlow(id: string): unknown;
    updateflowStateError(id: string, update: { error: unknown }): void;
  },
  closeVolumes?: () => Promise<RcloneUnmountReport | void>,
): Promise<void> {
  const { volumeErrors } = await cleanupJobResources(
    orchestration,
    jobId,
    store.getJobDefinitions(jobId),
    closeVolumes,
  );
  recordVolumeCleanupErrors(store, jobId, volumeErrors);
}

/**
 * Flushes and unmounts cloud-backed volumes, then removes job-scoped local
 * volumes (declared via `volumes`, `op.args.volumes`, or legacy
 * `container/create-volume`) and authenticated private Docker images
 * referenced across all revisions of a job once it ends.
 * Best-effort so one missing resource never blocks cleanup of the rest, while
 * returning any cloud-volume flush failures so the caller records them in the
 * job result.
 */
export async function cleanupJobResources(
  orchestration: Pick<
    ContainerOrchestrationInterface,
    'hasVolume' | 'deleteVolume' | 'deleteImage'
  >,
  jobId: string,
  definitions: JobDefinition[],
  closeVolumes?: () => Promise<RcloneUnmountReport | void>,
): Promise<CleanupJobResourcesResult> {
  const volumeErrors = await unmountCloudVolumes(closeVolumes);
  const { volumes, privateImages } = collectJobResources(jobId, definitions);

  const deletions: Promise<unknown>[] = [
    ...[...volumes].map((volume) => deleteVolumeIfPresent(orchestration, volume)),
    ...[...privateImages].map((image) => orchestration.deleteImage(image)),
  ];

  await Promise.allSettled(deletions);
  return { volumeErrors };
}

async function unmountCloudVolumes(
  closeVolumes?: () => Promise<RcloneUnmountReport | void>,
): Promise<string[]> {
  if (!closeVolumes) return [];
  try {
    const report = await closeVolumes();
    return report?.errors ?? [];
  } catch (error) {
    return [`Cloud volume cleanup failed: ${describeError(error)}`];
  }
}

function collectJobResources(
  jobId: string,
  definitions: JobDefinition[],
): CollectedJobResources {
  const collected: CollectedJobResources = {
    volumes: new Set(),
    privateImages: new Set(),
  };

  for (const definition of definitions) {
    for (const name of getLocalDeclaredVolumeNames(definition)) {
      collected.volumes.add(jobVolumeName(jobId, name));
    }
    for (const op of definition.ops) {
      if (op.type === 'container/create-volume') {
        const { name } = op.args as OperationArgsMap['container/create-volume'];
        if (name) collected.volumes.add(jobVolumeName(jobId, name));
      } else if (op.type === 'container/run') {
        collectContainerRunResources(
          jobId,
          definition,
          op.args as OperationArgsMap['container/run'],
          collected,
        );
      }
    }
  }

  return collected;
}

function collectContainerRunResources(
  jobId: string,
  definition: JobDefinition,
  args: OperationArgsMap['container/run'],
  collected: CollectedJobResources,
): void {
  for (const volume of args.volumes ?? []) {
    if (volume.name && !isCloudVolume(definition, volume.name)) {
      collected.volumes.add(jobVolumeName(jobId, volume.name));
    }
  }
  const image = args.image ?? definition.global?.image;
  if (args.authentication?.docker && image) collected.privateImages.add(image);
}

async function deleteVolumeIfPresent(
  orchestration: Pick<ContainerOrchestrationInterface, 'hasVolume' | 'deleteVolume'>,
  volume: string,
): Promise<void> {
  if (await orchestration.hasVolume(volume)) {
    await orchestration.deleteVolume(volume);
  }
}
