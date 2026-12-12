import type { JobDefinition, OperationArgsMap } from '@nosana/kit';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

/**
 * Removes authenticated private Docker images referenced across all revisions
 * of a job once it ends. Named volumes (both `op.args.volumes` and legacy
 * `container/create-volume`) stay in the node's 24h project-scoped cache.
 * Best-effort so one missing resource never blocks cleanup of the rest.
 */
export async function cleanupJobResources(
  orchestration: Pick<ContainerOrchestrationInterface, 'deleteImage'>,
  definitions: JobDefinition[],
): Promise<void> {
  const privateImages = new Set<string>();

  for (const definition of definitions) {
    for (const op of definition.ops) {
      if (op.type !== 'container/run') continue;
      const args = op.args as OperationArgsMap['container/run'];
      const image = args.image ?? definition.global?.image;
      if (args.authentication?.docker && image) privateImages.add(image);
    }
  }

  await Promise.allSettled(
    [...privateImages].map((image) => orchestration.deleteImage(image)),
  );
}
