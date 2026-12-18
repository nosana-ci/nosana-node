import {
  watchContainerStarts,
  type ContainerOrchestrationInterface,
  type ContainerStartWatch,
} from '@nosana/container-orchestrator';

/**
 * Calls `rebindContainer` for each container matching `labels` that
 * (re)starts, which loses its binds, and once for those running now: one may
 * have restarted while no sidecar was watching. A failure is logged, as there
 * is no request to fail; binding a volume already there changes nothing.
 */
export function watchVolumeRebinds(
  orchestration: ContainerOrchestrationInterface,
  labels: readonly string[],
  rebindContainer: (containerId: string) => Promise<void>,
): ContainerStartWatch {
  const rebind = (id: string) =>
    rebindContainer(id).catch((error: unknown) => {
      console.warn(`Could not bind volumes again in container ${id}: ${String(error)}`);
    });
  const watch = watchContainerStarts(orchestration.getConnection(), labels, (id) => void rebind(id));
  void orchestration
    .listContainersByLabels([...labels])
    .then((running) => Promise.all(running.map(({ Id }) => rebind(Id))));
  return watch;
}
