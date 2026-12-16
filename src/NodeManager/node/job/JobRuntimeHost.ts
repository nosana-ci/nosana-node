import http from 'http';
import fs from 'fs/promises';
import path from 'path';
import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { describeError } from '@nosana/common';
import {
  isJobRuntimeErrorReport,
  isReadableStatus,
  JOB_RUNTIME_HOST_PATHS as PATHS,
  writeJsonAtomic,
  type JobRuntimeErrorReport,
  type JobRuntimeStatus,
  type StopRequest,
  type StopReason,
} from '@nosana/job-runtime/host';

/** The longest unix socket path every platform takes (macOS: 104 with the NUL). */
const MAX_SOCKET_PATH_BYTES = 103;

/** The largest status taken: an inline run's last carries its whole flow state. */
const STATUS_BODY_LIMIT = '256mb';
const ERROR_REPORT_BODY_LIMIT = '64kb';

export interface JobRuntimeHostOptions {
  /** The socket the server listens on, in the directory the sidecar binds. */
  socketPath: string;
  /** The one job this socket is for. */
  jobAddress: string;
  /** Signs an authorization header for the job address with the node wallet. */
  sign: (jobAddress: string) => Promise<string>;
  /** Where the sidecar's status is kept, in the job's directory. */
  statusFile: string;
  /** Each status the sidecar sends, once it is kept. */
  onStatus?: (status: JobRuntimeStatus) => void;
  /** Each sanitized diagnostic error the sidecar reports for the host-manager errors API. */
  onErrorReport?: (report: JobRuntimeErrorReport) => void;
}

/** A handler whose rejection goes to the error handler. */
function handle(
  fn: (req: Request, res: Response) => Promise<unknown> | unknown,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

/**
 * The node's side of a job's runtime socket (see @nosana/job-runtime/host):
 * what the job's sidecar needs of the node live, for the one job it was made
 * for: the node's signature, the job's stop, and keeping its status.
 */
export class JobRuntimeHost {
  private readonly server: http.Server;

  private stopRequest: StopRequest | undefined;
  private readonly stopWaiters = new Set<Response>();

  constructor(private readonly options: JobRuntimeHostOptions) {
    this.server = http.createServer(this.routes());
    // `/stop` is held open until the job is stopped.
    this.server.requestTimeout = 0;
    this.server.timeout = 0;
  }

  async listen(): Promise<void> {
    const { socketPath } = this.options;
    const length = Buffer.byteLength(socketPath);
    if (length > MAX_SOCKET_PATH_BYTES) {
      throw new Error(
        `The job runtime socket path is ${length} bytes, more than the ` +
          `${MAX_SOCKET_PATH_BYTES} a unix socket takes: ${socketPath}. ` +
          'Use a shorter node data directory (--config).',
      );
    }
    await fs.mkdir(path.dirname(socketPath), { recursive: true });
    // A socket left by a node that died would make listen() fail.
    await fs.rm(socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(socketPath, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    // The sidecar may run as another user than the node; it is the only
    // thing that sees this directory.
    await fs.chmod(socketPath, 0o666);
  }

  /** Answers the sidecar's `/stop`, now and on every later poll. */
  stop(reason: StopReason): void {
    this.stopRequest ??= { reason };
    for (const res of this.stopWaiters) res.json(this.stopRequest);
    this.stopWaiters.clear();
  }

  async close(): Promise<void> {
    for (const res of this.stopWaiters) res.destroy();
    this.stopWaiters.clear();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await fs.rm(this.options.socketPath, { force: true }).catch(() => undefined);
  }

  private routes(): express.Express {
    const { options } = this;
    const app = express();

    // The job address, and nothing the sidecar sent.
    app.get(
      PATHS.signAuth,
      handle(async (_req, res) => {
        res.json({ authorization: await options.sign(options.jobAddress) });
      }),
    );

    app.get(PATHS.stop, (_req, res) => {
      if (this.stopRequest) return res.json(this.stopRequest);
      this.stopWaiters.add(res);
      res.once('close', () => this.stopWaiters.delete(res));
    });

    app.put(PATHS.status, express.json({ limit: STATUS_BODY_LIMIT }), (req, res) => {
      const status: unknown = req.body;
      if (!isReadableStatus(status)) {
        return res.status(400).json({ error: 'not a job runtime status' });
      }
      writeJsonAtomic(options.statusFile, status);
      res.status(204).end();
      options.onStatus?.(status);
    });

    app.post(PATHS.error, express.json({ limit: ERROR_REPORT_BODY_LIMIT }), (req, res) => {
      const report: unknown = req.body;
      if (!isJobRuntimeErrorReport(report)) {
        return res.status(400).json({ error: 'not a job runtime error report' });
      }
      res.status(204).end();
      options.onErrorReport?.(report);
    });

    app.use((_req: Request, res: Response) => {
      res.status(404).json({ error: 'not found' });
    });
    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      res.status(400).json({ error: describeError(error) });
    });

    return app;
  }
}
