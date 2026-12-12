import type { JobDefinition, OperationArgsMap } from '@nosana/kit';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { jobVolumeName } from '../provider/JobVolumes.js';
import { isCloudVolume } from '../provider/rclone/rcloneVolumeSpec.js';

interface CollectedJobResources {
  volumes: Set<string>;
  privateImages: Set<string>;
}

/**
 * Removes job-scoped volumes (declared via `op.args.volumes` or legacy
 * `container/create-volume`) and authenticated private Docker images
 * referenced across all revisions of a job once it ends.
 * Best-effort so one missing resource never blocks cleanup of the rest.
 */
export async function cleanupJobResources(
  orchestration: Pick<
    ContainerOrchestrationInterface,
    'hasVolume' | 'deleteVolume' | 'deleteImage'
  >,
  jobId: string,
  definitions: JobDefinition[],
  closeVolumes?: () => Promise<void>,
): Promise<void> {
  if (closeVolumes) {
    await closeVolumes().catch(() => undefined);
  }
  const { volumes, privateImages } = collectJobResources(jobId, definitions);

  const deletions: Promise<unknown>[] = [
    ...[...volumes].map((volume) => deleteVolumeIfPresent(orchestration, volume)),
    ...[...privateImages].map((image) => orchestration.deleteImage(image)),
  ];

  await Promise.allSettled(deletions);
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
    for (const [name, volumeDef] of Object.entries(definition.volumes ?? {})) {
      if (volumeDef.type === 'local') collected.volumes.add(jobVolumeName(jobId, name));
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
