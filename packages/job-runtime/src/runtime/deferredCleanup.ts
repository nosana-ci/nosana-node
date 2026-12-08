import type { JobDefinition, OperationArgsMap } from '@nosana/kit';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

/**
 * Removes job-scoped volumes (`container/create-volume`) and authenticated
 * private Docker images referenced across all revisions of a job once it ends.
 * Best-effort so one missing resource never blocks cleanup of the rest.
 */
export async function cleanupJobDefinitions(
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
          ?.name;
        if (name) volumes.add(`${jobId}-${name}`);
      } else if (op.type === 'container/run') {
        const args = op.args as OperationArgsMap['container/run'];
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
