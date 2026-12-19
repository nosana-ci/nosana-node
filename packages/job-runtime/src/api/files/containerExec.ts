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

  const { stdout, stderr, stoppedEarly } = await readDemuxedStream(
    stream,
    options,
  );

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

/** Only buffer partial frame headers. A large directory can span thousands
 * of chunks, and the listing limit counts separators in stdout alone. */
function createExecOutput() {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const header = Buffer.alloc(DOCKER_FRAME_HEADER_BYTES);
  let headerBytes = 0;
  let remaining = 0;
  let destination = stdout;
  let separators = 0;

  function append(chunk: Buffer) {
    let offset = 0;
    while (offset < chunk.length) {
      if (remaining === 0) {
        const length = chunk.copy(header, headerBytes, offset);
        headerBytes += length;
        offset += length;
        if (headerBytes < header.length) return;
        headerBytes = 0;
        if (!isFrameHeader(header)) {
          // Some engines return plain stdout without multiplexing.
          destination = stdout;
          remaining = Infinity;
          write(Buffer.from(header));
          continue;
        }
        destination = header[0] === 2 ? stderr : stdout;
        remaining = header.readUInt32BE(4);
        continue;
      }
      const length = Math.min(remaining, chunk.length - offset);
      write(chunk.subarray(offset, offset + length));
      remaining -= length;
      offset += length;
    }
  }

  function write(payload: Buffer) {
    destination.push(payload);
    if (destination === stdout) separators += countNulBytes(payload);
  }

  function collect() {
    if (headerBytes) stdout.push(header.subarray(0, headerBytes));
    return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
  }

  return {
    append,
    collect,
    get separators() {
      return separators;
    },
  };
}

function isFrameHeader(header: Buffer): boolean {
  return header[0] <= 2 && header.readUIntBE(1, 3) === 0;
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
  options: ContainerExecOptions,
): Promise<{ stdout: Buffer; stderr: Buffer; stoppedEarly: boolean }> {
  const {
    timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    stopAfterNulCount = Infinity,
  } = options;
  return new Promise((resolve, reject) => {
    const output = createExecOutput();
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
      resolve({ ...output.collect(), stoppedEarly });
    };

    const timer = setTimeout(() => {
      finish(
        new ContainerFilesError(
          'Container command timed out; operation may still be running in the container',
          504,
        ),
      );
    }, timeoutMs);
    timer.unref();

    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxOutputBytes) {
        finish(
          new ContainerFilesError(
            'Container command output exceeded size limit',
            502,
          ),
        );
        return;
      }
      output.append(buf);
      if (output.separators >= stopAfterNulCount) finish(undefined, true);
    });
    stream.on('end', () => finish());
    stream.on('error', (err) => {
      console.error(`Container exec stream failed: ${err.message}`);
      finish(new ContainerFilesError('Container command stream failed', 502));
    });
  });
}
