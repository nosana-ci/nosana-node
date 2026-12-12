import { randomBytes } from 'crypto';
import fs from 'fs/promises';
import http from 'http';
import path from 'path';
import type { ContainerCreateOptions } from 'dockerode';
import { describeError } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { ReclaimResult } from './reclaimDiskSpace.js';

/** Mount path of the reclaim unix socket inside the resource-manager container. */
export const RECLAIM_CONTAINER_SOCKET = '/reclaim/reclaim.sock';

/** Longest unix domain socket path accepted across Linux and macOS. */
const MAX_SOCKET_PATH_BYTES = 103;
const MAX_BODY_BYTES = 64 * 1024;

export type ReclaimHandler = (neededBytes?: number) => Promise<ReclaimResult>;

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('request body too large');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseNeededBytes(raw: string): { ok: true; neededBytes?: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'invalid JSON body' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'request body must be a JSON object' };
  }

  const { neededBytes } = parsed as { neededBytes?: unknown };
  if (neededBytes === undefined) return { ok: true };
  if (typeof neededBytes !== 'number' || !Number.isFinite(neededBytes) || neededBytes < 0) {
    return { ok: false, error: 'neededBytes must be a non-negative number' };
  }
  return { ok: true, neededBytes };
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

/**
 * Starts a per-container `ReclaimServer` inside `socketDir`, resolves its
 * host-side bind path, and returns the updated container options. Falls back
 * cleanly to `args` unchanged if socket setup fails.
 */
export async function attachReclaimSocket(
  socketDir: string | undefined,
  onReclaim: ReclaimHandler | undefined,
  orchestration: Pick<ContainerOrchestrationInterface, 'resolveHostPath'>,
  args: ContainerCreateOptions,
): Promise<{ server?: ReclaimServer; containerArgs: ContainerCreateOptions }> {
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
 * Reference-counted tracker of resource keys and Docker volume names currently
 * being downloaded, so live reclamation never evicts an in-flight download.
 */
export class ActiveVolumeTracker {
  private readonly counts = new Map<string, number>();

  get keys(): ReadonlySet<string> {
    return new Set(this.counts.keys());
  }

  public async track<T>(names: string[], run: () => Promise<T>): Promise<T> {
    for (const key of names) {
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    }
    try {
      return await run();
    } finally {
      for (const key of names) {
        const remaining = (this.counts.get(key) ?? 1) - 1;
        if (remaining <= 0) this.counts.delete(key);
        else this.counts.set(key, remaining);
      }
    }
  }
}

/**
 * Runs a resource-manager download with an optional per-container
 * `ReclaimServer` unix socket mounted and cleaned up automatically.
 */
export async function withReclaimSocketSession<T>(
  options: {
    socketDir?: string;
    onReclaim?: ReclaimHandler;
    orchestration: Pick<ContainerOrchestrationInterface, 'resolveHostPath'>;
    args: ContainerCreateOptions;
  },
  run: (containerArgs: ContainerCreateOptions) => Promise<T>,
): Promise<T> {
  const { server, containerArgs } = await attachReclaimSocket(
    options.socketDir,
    options.onReclaim,
    options.orchestration,
    options.args,
  );
  try {
    return await run(containerArgs);
  } finally {
    await server?.close();
  }
}

/**
 * Minimal HTTP-over-unix-socket server that lets the `resource-manager`
 * download container trigger centralized LRU disk reclamation via
 * `POST /reclaim`.
 */
export class ReclaimServer {
  private readonly server: http.Server;
  private listening = false;

  constructor(
    public readonly socketPath: string,
    private readonly onReclaim: ReclaimHandler,
  ) {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  public async listen(): Promise<string> {
    const length = Buffer.byteLength(this.socketPath);
    if (length > MAX_SOCKET_PATH_BYTES) {
      throw new Error(
        `Reclaim socket path is ${length} bytes, exceeding ${MAX_SOCKET_PATH_BYTES}: ${this.socketPath}`,
      );
    }

    await fs.mkdir(path.dirname(this.socketPath), { recursive: true });
    await fs.rm(this.socketPath, { force: true });

    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, () => {
        this.server.off('error', reject);
        this.listening = true;
        resolve();
      });
    });

    // The resource-manager container may run as a different UID than the host or sidecar.
    await fs.chmod(this.socketPath, 0o666);
    return this.socketPath;
  }

  public async close(): Promise<void> {
    if (this.listening) {
      this.listening = false;
      this.server.closeAllConnections();
      await new Promise<void>((resolve) => this.server.close(() => resolve()));
    }
    await fs.rm(this.socketPath, { force: true }).catch(() => undefined);
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.url !== '/reclaim') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }

    try {
      const raw = await readRequestBody(req);
      const parsed = parseNeededBytes(raw);
      if (!parsed.ok) {
        sendJson(res, 400, { error: parsed.error });
        return;
      }
      const result = await this.onReclaim(parsed.neededBytes);
      sendJson(res, 200, {
        ok: result.ok,
        freedBytes: result.freedBytes,
        evicted: result.evicted,
        freeBytes: result.freeBytes,
      });
    } catch (error) {
      sendJson(res, 500, { error: describeError(error) });
    }
  }
}
