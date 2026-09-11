import { DockerContainerOrchestration } from './docker/index.js';
import { PodmanContainerOrchestration } from './podman/index.js';

import type { NodeRepository } from '../../repository/NodeRepository.js';
import type { ContainerOrchestrationInterface } from './interface.js';

export function selectContainerOrchestrationProvider(
  provider: string,
  url: string,
  gpu: string,
  teeRuntime: string | undefined,
  repository: NodeRepository,
): ContainerOrchestrationInterface {
  if (provider !== 'docker' && teeRuntime === 'SEV-SNP') {
    throw new Error('Custom runtimes are only supported with the Docker provider.');
  }

  switch (provider) {
    case 'podman':
      return new PodmanContainerOrchestration(url, gpu, teeRuntime, repository);
    case 'docker':
    default:
      return new DockerContainerOrchestration(url, gpu, teeRuntime, repository);
  }
}
