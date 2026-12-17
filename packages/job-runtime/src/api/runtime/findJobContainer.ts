import type { Container } from 'dockerode';
import {
  type ContainerOrchestrationInterface,
  JOB_LABEL,
  OP_LABEL,
  isSafeIdentifier,
} from '@nosana/container-orchestrator';

/** What container-scoped APIs need from the container runtime. */
export type ContainerRuntime = Pick<
  ContainerOrchestrationInterface,
  'listContainersByLabels' | 'getContainer'
>;

export class ContainerLookupError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'ContainerLookupError';
  }
}

/**
 * Resolves the single running operation container for a job (optionally
 * narrowed to one `op`). Requiring `OP_LABEL` keeps sidecars such as `frpc`
 * and `ssh-sidecar` out of the selection.
 */
export async function findJobContainer(
  docker: ContainerRuntime,
  jobId: string,
  op?: string,
  context = 'container access',
): Promise<Container> {
  assertSafeSelector(jobId, 'job id', context);
  if (op !== undefined) {
    assertSafeSelector(op, 'operation selector', context);
  }

  const containers = await docker.listContainersByLabels([
    `${JOB_LABEL}=${jobId}`,
    op ? `${OP_LABEL}=${op}` : OP_LABEL,
  ]);

  if (containers.length === 0) {
    throw new ContainerLookupError(
      `No running container found for job ${jobId}`,
      404,
    );
  }
  if (containers.length > 1) {
    throw new ContainerLookupError(
      `Multiple running containers found for job ${jobId}; specify an operation`,
      409,
    );
  }

  return docker.getContainer(containers[0].Id);
}

export function assertSafeSelector(
  value: string,
  what: string,
  context = 'container access',
): void {
  if (!isSafeIdentifier(value)) {
    throw new ContainerLookupError(
      `Invalid ${what} for ${context}: ${value}`,
      400,
    );
  }
}
