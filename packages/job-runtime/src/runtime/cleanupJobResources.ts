import type { JobDefinition, OperationArgsMap } from '@nosana/kit';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { jobVolumeName } from '../provider/JobVolumes.js';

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
): Promise<void> {
  const volumes = new Set<string>();
  const privateImages = new Set<string>();

  for (const definition of definitions) {
    for (const op of definition.ops) {
      if (op.type === 'container/create-volume') {
        const name = (op.args as OperationArgsMap['container/create-volume'])
          .name;
        if (name) volumes.add(jobVolumeName(jobId, name));
      } else if (op.type === 'container/run') {
        const args = op.args as OperationArgsMap['container/run'];
        for (const volume of args.volumes ?? []) {
          if (volume.name) volumes.add(jobVolumeName(jobId, volume.name));
        }
        const image = args.image ?? definition.global?.image;
        if (args.authentication?.docker && image) privateImages.add(image);
      }
    }
  }

  const deletions: Promise<unknown>[] = [
    ...[...volumes].map((volume) =>
      orchestration
        .hasVolume(volume)
        .then((exists) =>
          exists ? orchestration.deleteVolume(volume) : undefined,
        ),
    ),
    ...[...privateImages].map((image) => orchestration.deleteImage(image)),
  ];

  await Promise.allSettled(deletions);
}
