import type { Container, Exec } from 'dockerode';
import type { Readable } from 'stream';

import { ContainerFilesError } from './types.js';

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DOCKER_FRAME_HEADER_BYTES = 8;
const INSPECT_RETRY_DELAYS_MS = [20, 50, 100, 200, 300] as const;

export interface ContainerExecResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
  stoppedEarly?: boolean;
}

export interface ContainerExecOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Stop reading and destroy the stream once this many NUL bytes arrive. */
  stopAfterNulCount?: number;
}

const STDERR_STATUS_PATTERNS: ReadonlyArray<{
  status: number;
  patterns: readonly string[];
}> = [
  { status: 403, patterns: ['permission denied', 'read-only file system'] },
  { status: 404, patterns: ['no such file or directory'] },
  {
    status: 409,
    patterns: ['file exists', 'is a directory', 'directory not empty'],
  },
];

/**
 * Runs a non-TTY command inside a running container, demultiplexes Docker's
 * 8-byte stdout/stderr frame headers, polls `exec.inspect()` until finished,
 * and enforces timeout and output caps.
 */
export async function runContainerExec(
  container: Container,
  cmd: string[],
  options: ContainerExecOptions = {},
): Promise<ContainerExecResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  const exec = await container.exec({
    AttachStdin: false,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    Cmd: cmd,
  });

  const stream = (await exec.start({
    hijack: false,
    stdin: false,
    Tty: false,
  })) as unknown as Readable;

  const { stdout, stderr, stoppedEarly } = await readDemuxedStream(stream, {
    timeoutMs,
    maxOutputBytes,
    stopAfterNulCount: options.stopAfterNulCount,
  });

  if (stoppedEarly) {
    return { exitCode: 0, stdout, stderr, stoppedEarly: true };
  }

  const exitCode = await waitForExitCode(exec);
  return { exitCode, stdout, stderr };
}

/**
 * Translates common stderr / exit-code failures from container exec commands
 * (distroless missing tools, EACCES, ENOENT, EEXIST) into HTTP statuses.
 */
export function throwExecCommandError(
  action: string,
  result: ContainerExecResult,
): never {
  const detail =
    result.stderr.toString('utf8').trim() || `exit ${result.exitCode}`;
  const lower = detail.toLowerCase();

  if (isMissingPosixTool(result.exitCode, lower)) {
    throw new ContainerFilesError(
      `Container does not provide required POSIX utilities for ${action}`,
      501,
    );
  }

  const status = matchStderrStatus(lower) ?? 502;
  throw new ContainerFilesError(`${action} failed: ${detail}`, status);
}

/**
 * Demultiplexes Docker's non-TTY attach stream (`[stream,0,0,0,len:u32be]`).
 * Falls back to raw stdout if a fake/podman stream does not carry frame headers.
 */
export function demuxDockerFrames(raw: Buffer): {
  stdout: Buffer;
  stderr: Buffer;
} {
  if (raw.length === 0) {
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let offset = 0;

  while (offset + DOCKER_FRAME_HEADER_BYTES <= raw.length) {
    const streamType = raw[offset];
    const reserved = raw[offset + 1] | raw[offset + 2] | raw[offset + 3];
    const frameLength = raw.readUInt32BE(offset + 4);
    const frameEnd = offset + DOCKER_FRAME_HEADER_BYTES + frameLength;

    if (
      (streamType !== 1 && streamType !== 2 && streamType !== 0) ||
      reserved !== 0 ||
      frameEnd > raw.length
    ) {
      if (offset === 0) {
        return { stdout: raw, stderr: Buffer.alloc(0) };
      }
      break;
    }

    const payload = raw.subarray(offset + DOCKER_FRAME_HEADER_BYTES, frameEnd);
    if (streamType === 2) stderrChunks.push(payload);
    else stdoutChunks.push(payload);
    offset = frameEnd;
  }

  return {
    stdout: Buffer.concat(stdoutChunks),
    stderr: Buffer.concat(stderrChunks),
  };
}

/**
 * Polls `exec.inspect()` briefly if the daemon still reports `Running: true`
 * right after the attach stream closes (a known Docker/Podman race).
 */
async function waitForExitCode(exec: Exec): Promise<number> {
  for (let attempt = 0; attempt <= INSPECT_RETRY_DELAYS_MS.length; attempt++) {
    const info = await exec.inspect().catch(() => undefined);
    if (info && !info.Running && typeof info.ExitCode === 'number') {
      return info.ExitCode;
    }
    const delay = INSPECT_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return 1;
}

function isMissingPosixTool(exitCode: number, lowerStderr: string): boolean {
  return (
    exitCode === 126 ||
    exitCode === 127 ||
    lowerStderr.includes('executable file not found') ||
    lowerStderr.includes('no such file or directory: unknown')
  );
}

function matchStderrStatus(lowerStderr: string): number | undefined {
  for (const rule of STDERR_STATUS_PATTERNS) {
    if (rule.patterns.some((pattern) => lowerStderr.includes(pattern))) {
      return rule.status;
    }
  }
  return undefined;
}

function countNulBytes(buf: Buffer): number {
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) count++;
  }
  return count;
}

function readDemuxedStream(
  stream: Readable,
  options: {
    timeoutMs: number;
    maxOutputBytes: number;
    stopAfterNulCount?: number;
  },
): Promise<{ stdout: Buffer; stderr: Buffer; stoppedEarly: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (err?: Error, stoppedEarly = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        stream.destroy();
        reject(err);
        return;
      }
      if (stoppedEarly) stream.destroy();
      const { stdout, stderr } = demuxDockerFrames(Buffer.concat(chunks));
      resolve({ stdout, stderr, stoppedEarly });
    };

    const timer = setTimeout(() => {
      finish(
        new ContainerFilesError(
          'Container command timed out; operation may still be running in the container',
          504,
        ),
      );
    }, options.timeoutMs);
    timer.unref();

    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > options.maxOutputBytes) {
        finish(
          new ContainerFilesError(
            'Container command output exceeded size limit',
            502,
          ),
        );
        return;
      }
      chunks.push(buf);
      if (
        options.stopAfterNulCount !== undefined &&
        countPayloadNuls(chunks) >= options.stopAfterNulCount
      ) {
        finish(undefined, true);
      }
    });
    stream.on('end', () => finish());
    stream.on('error', (err) => {
      console.error(`Container exec stream failed: ${err.message}`);
      finish(new ContainerFilesError('Container command stream failed', 502));
    });
  });
}

function countPayloadNuls(chunks: Buffer[]): number {
  return countNulBytes(demuxDockerFrames(Buffer.concat(chunks)).stdout);
}
