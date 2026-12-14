import fs from 'fs/promises';
import http from 'http';
import path from 'path';
import { describeError } from '@nosana/common';

import type { ReclaimResult } from './DiskSpaceReclaimer.js';
import { parseNeededBytes, readRequestBody, sendJson } from './reclaimHttp.js';

/** Longest unix domain socket path accepted across Linux and macOS. */
const MAX_SOCKET_PATH_BYTES = 103;

export type ReclaimHandler = (neededBytes?: number) => Promise<ReclaimResult>;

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
      const parsed = parseNeededBytes(await readRequestBody(req));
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
