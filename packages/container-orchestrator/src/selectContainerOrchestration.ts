import { DockerContainerOrchestration } from './docker/index.js';
import { PodmanContainerOrchestration } from './podman/index.js';

import type { OrchestrationHooks } from './hooks.js';
import type { ContainerOrchestrationInterface } from './interface.js';

export function selectContainerOrchestrationProvider(
  provider: string,
  socketPath: string,
  gpu: string,
  teeRuntime: string | undefined,
  hooks: OrchestrationHooks = {},
): ContainerOrchestrationInterface {
  if (provider !== 'docker' && teeRuntime === 'SEV-SNP') {
    throw new Error('Custom runtimes are only supported with the Docker provider.');
  }

  switch (provider) {
    case 'podman':
      return new PodmanContainerOrchestration(socketPath, gpu, teeRuntime, hooks);
    case 'docker':
    default:
      return new DockerContainerOrchestration(socketPath, gpu, teeRuntime, hooks);
  }
}
