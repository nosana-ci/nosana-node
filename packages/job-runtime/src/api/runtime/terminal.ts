import type { Duplex } from 'stream';
import type { Container, Exec } from 'dockerode';

import type { JobTerminalPort, JobTerminalSession } from '../types.js';
import {
  type ContainerOrchestrationInterface,
  JOB_LABEL,
  OP_LABEL,
  isSafeIdentifier,
} from '@nosana/container-orchestrator';

/** What the terminal needs from the container runtime: the job's containers
 * by label, and a handle per container to exec into. */
export type ContainerRuntime = Pick<
  ContainerOrchestrationInterface,
  'listContainersByLabels' | 'getContainer'
>;

/**
 * Over the shared orchestrator interface, so it serves docker and podman
 * alike.
 */

const DEFAULT_TERMINAL_COLS = 80;
const DEFAULT_TERMINAL_ROWS = 24;
const MAX_TERMINAL_DIMENSION = 1000;

/**
 * Finds the single running container that belongs to a job (optionally scoped
 * to a specific operation) and opens an interactive PTY exec session into it.
 */
export function createRuntimeTerminal(docker: ContainerRuntime): JobTerminalPort {
  return (jobId, options) => createJobTerminalExec(docker, jobId, options);
}

export async function createJobTerminalExec(
  docker: ContainerRuntime,
  jobId: string,
  options: {
    op?: string;
    cols?: number;
    rows?: number;
  } = {},
): Promise<JobTerminalSession> {
  assertSafeSelector(jobId, 'job id');
  if (options.op !== undefined) {
    assertSafeSelector(options.op, 'operation selector');
  }

  const container = await findJobContainer(docker, jobId, options.op);

  const exec = await container.exec({
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
    // Pick bash when it is available, otherwise fall back to a POSIX shell.
    Cmd: [
      '/bin/sh',
      '-c',
      'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi',
    ],
  });

  const stream = (await exec.start({
    hijack: true,
    stdin: true,
    Tty: true,
  })) as unknown as Duplex;

  const resize = async ({ cols, rows }: { cols?: number; rows?: number }) => {
    await exec
      .resize({
        h: clampDimension(rows, DEFAULT_TERMINAL_ROWS),
        w: clampDimension(cols, DEFAULT_TERMINAL_COLS),
      })
      .catch(() => undefined);
  };
  await resize(options);

  return {
    stream,
    resize,
    inspectExitCode: () => inspectExitCode(exec),
    close: () => {
      try {
        stream.destroy();
      } catch {
        // best effort
      }
    },
  };
}

async function findJobContainer(
  docker: ContainerRuntime,
  jobId: string,
  op?: string,
): Promise<Container> {
  // Requiring the operation label keeps the job's SSH sidecars, which carry
  // the job label too, out of the selection.
  const containers = await docker.listContainersByLabels([
    `${JOB_LABEL}=${jobId}`,
    op ? `${OP_LABEL}=${op}` : OP_LABEL,
  ]);

  if (containers.length === 0) {
    throw new Error(`No running container found for job ${jobId}`);
  }
  if (containers.length > 1) {
    throw new Error(
      `Multiple running containers found for job ${jobId}; specify an operation`,
    );
  }

  return docker.getContainer(containers[0].Id);
}

async function inspectExitCode(exec: Exec): Promise<number | null> {
  try {
    const info = await exec.inspect();
    if (info.Running) return null;
    return typeof info.ExitCode === 'number' ? info.ExitCode : null;
  } catch {
    return null;
  }
}

function clampDimension(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value) || value === undefined) return fallback;
  const rounded = Math.floor(value);
  if (rounded < 1) return 1;
  if (rounded > MAX_TERMINAL_DIMENSION) return MAX_TERMINAL_DIMENSION;
  return rounded;
}

function assertSafeSelector(value: string, what: string): void {
  if (!isSafeIdentifier(value)) {
    throw new Error(`Invalid ${what} for terminal access: ${value}`);
  }
}
