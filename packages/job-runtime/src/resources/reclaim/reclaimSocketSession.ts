import { randomBytes } from 'crypto';
import path from 'path';
import type { ContainerCreateOptions } from 'dockerode';
import { describeError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { ReclaimServer, type ReclaimHandler } from './ReclaimServer.js';

/** Mount path of the reclaim unix socket inside the resource-manager container. */
export const RECLAIM_CONTAINER_SOCKET = '/reclaim/reclaim.sock';

export interface ReclaimSocketSessionOptions {
  socketDir?: string;
  onReclaim?: ReclaimHandler;
  orchestration: Pick<ContainerOrchestrationInterface, 'resolveHostPath'>;
  args: ContainerCreateOptions;
}

/**
 * Runs a resource-manager download with an optional per-container
 * `ReclaimServer` unix socket mounted and cleaned up automatically.
 */
export async function withReclaimSocketSession<T>(
  options: ReclaimSocketSessionOptions,
  run: (containerArgs: ContainerCreateOptions) => Promise<T>,
): Promise<T> {
  const { server, containerArgs } = await attachReclaimSocket(options);
  try {
    return await run(containerArgs);
  } finally {
    await server?.close();
  }
}

/**
 * Starts a per-container `ReclaimServer` inside `socketDir`, resolves its
 * host-side bind path, and returns the updated container options. Falls back
 * cleanly to `args` unchanged if socket setup fails.
 */
export async function attachReclaimSocket({
  socketDir,
  onReclaim,
  orchestration,
  args,
}: ReclaimSocketSessionOptions): Promise<{
  server?: ReclaimServer;
  containerArgs: ContainerCreateOptions;
}> {
  if (!socketDir || !onReclaim) {
    return { containerArgs: args };
  }

  const socketPath = path.join(
    socketDir,
    `reclaim-${randomBytes(3).toString('hex')}.sock`,
  );
  const server = new ReclaimServer(socketPath, onReclaim);
  try {
    await server.listen();
    const hostSocketPath = await orchestration.resolveHostPath(socketPath);
    return {
      server,
      containerArgs: withReclaimSocket(args, hostSocketPath),
    };
  } catch (error) {
    await server.close();
    console.warn(
      `Could not start reclaim socket in ${socketDir}; continuing without RECLAIM_SOCKET: ${describeError(error)}`,
    );
    return { containerArgs: args };
  }
}

/**
 * Adds the `RECLAIM_SOCKET` env var and unix-socket bind mount to a
 * `resource-manager` container's create options without mutating the input.
 */
export function withReclaimSocket(
  args: ContainerCreateOptions,
  hostSocketPath: string,
): ContainerCreateOptions {
  return {
    ...args,
    Env: [...(args.Env ?? []), `RECLAIM_SOCKET=${RECLAIM_CONTAINER_SOCKET}`],
    HostConfig: {
      ...args.HostConfig,
      Mounts: [
        ...(args.HostConfig?.Mounts ?? []),
        {
          Target: RECLAIM_CONTAINER_SOCKET,
          Source: hostSocketPath,
          Type: 'bind',
        },
      ],
    },
  };
}
