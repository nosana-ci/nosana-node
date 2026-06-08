import type { Duplex } from 'stream';
import type Dockerode from 'dockerode';
import type { Container, Exec } from 'dockerode';

export const TERMINAL_JOB_LABEL = 'com.nosana.job';
export const TERMINAL_OP_LABEL = 'com.nosana.op';

const DEFAULT_TERMINAL_COLS = 80;
const DEFAULT_TERMINAL_ROWS = 24;
const MAX_TERMINAL_DIMENSION = 1000;

export type TerminalSession = {
  stream: Duplex;
  resize: (size: { cols: number; rows: number }) => Promise<void>;
  inspectExitCode: () => Promise<number | null>;
  close: () => void;
};

/**
 * Finds the single running container that belongs to a job (optionally scoped
 * to a specific operation) and opens an interactive PTY exec session into it.
 *
 * Mirrors the container selection performed by the ssh gateway's
 * nosana-attach helper, but runs in-process over the node's own runtime
 * socket instead of going through the ssh gateway.
 */
export async function createJobTerminalExec(
  docker: Dockerode,
  jobId: string,
  options: {
    op?: string;
    cols?: number;
    rows?: number;
  } = {},
): Promise<TerminalSession> {
  assertSafeJobId(jobId);
  if (options.op !== undefined) {
    assertSafeOpSelector(options.op);
  }

  const container = await findJobContainer(docker, jobId, options.op);

  const cols = clampDimension(options.cols, DEFAULT_TERMINAL_COLS);
  const rows = clampDimension(options.rows, DEFAULT_TERMINAL_ROWS);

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

  await exec.resize({ h: rows, w: cols }).catch(() => undefined);

  return {
    stream,
    resize: async ({ cols: nextCols, rows: nextRows }) => {
      await exec
        .resize({
          h: clampDimension(nextRows, DEFAULT_TERMINAL_ROWS),
          w: clampDimension(nextCols, DEFAULT_TERMINAL_COLS),
        })
        .catch(() => undefined);
    },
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
  docker: Dockerode,
  jobId: string,
  op?: string,
): Promise<Container> {
  const label = [`${TERMINAL_JOB_LABEL}=${jobId}`];
  if (op) {
    label.push(`${TERMINAL_OP_LABEL}=${op}`);
  }

  const containers = await docker.listContainers({
    filters: { label, status: ['running'] },
  });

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

function assertSafeJobId(jobId: string): void {
  if (!/^[A-Za-z0-9._:-]+$/.test(jobId)) {
    throw new Error(`Invalid job id for terminal access: ${jobId}`);
  }
}

function assertSafeOpSelector(op: string): void {
  if (!/^[A-Za-z0-9._:-]+$/.test(op)) {
    throw new Error(`Invalid operation selector for terminal access: ${op}`);
  }
}
