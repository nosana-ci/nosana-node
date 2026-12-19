import type { Response } from 'express';

import {
  assertDownloadablePath,
  normalizeContainerPath,
} from '../files/containerPath.js';
import { formatContentDisposition } from '../files/downloadHeaders.js';
import type { DownloadTokenStore } from '../files/downloadTokens.js';
import {
  ContainerFilesError,
  type ContainerFilesPort,
  type DownloadDisposition,
} from '../files/types.js';
import { ContainerLookupError } from '../runtime/findJobContainer.js';
import type { JobRuntimeRequest } from '../types.js';

const FINISHED_FLOW_STATUSES = new Set(['success', 'failed', 'stopped']);
const DOWNLOAD_RESPONSE_HEADERS = [
  'Content-Disposition',
  'Content-Length',
  'Content-Type',
  'X-File-Truncated',
  'X-File-Total-Size',
] as const;

function knownErrorStatus(error: unknown): number | undefined {
  if (
    error instanceof ContainerFilesError ||
    error instanceof ContainerLookupError
  ) {
    return error.status;
  }
  return undefined;
}

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function queryBoolean(value: unknown, fallback = false): boolean {
  if (value === undefined || value === '') return fallback;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new ContainerFilesError(
    `Invalid boolean parameter: ${String(value)}`,
    400,
  );
}

function bodyBoolean(
  value: unknown,
  field: string,
  fallback = false,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  throw new ContainerFilesError(`${field} must be a boolean`, 400);
}

function toWholeNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : undefined;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return Number.parseInt(value, 10);
  }
  return undefined;
}

function parseOptionalInt(
  value: unknown,
  field: string,
  min = 0,
): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = toWholeNumber(value);
  if (parsed === undefined || parsed < min) {
    throw new ContainerFilesError(`Invalid ${field} parameter`, 400);
  }
  return parsed;
}

function parseDisposition(value: unknown): DownloadDisposition {
  if (value === undefined || value === '') return 'attachment';
  if (value === 'attachment' || value === 'inline') return value;
  throw new ContainerFilesError(
    `Invalid disposition parameter: ${String(value)}`,
    400,
  );
}

function parseContentLength(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  if (!/^\d+$/.test(header.trim())) {
    throw new ContainerFilesError('Invalid Content-Length header', 400);
  }
  return Number.parseInt(header.trim(), 10);
}

function resolveActiveFilesPort(req: JobRuntimeRequest): {
  jobId: string;
  files: ContainerFilesPort;
} {
  if (!req.jobRuntime) {
    throw new ContainerFilesError('Job runtime context missing', 500);
  }
  const { jobId, deps } = req.jobRuntime;
  const flow = deps.flows.getFlow(jobId);
  if (!flow || FINISHED_FLOW_STATUSES.has(flow.state?.status)) {
    throw new ContainerFilesError('Could not find active job', 404);
  }
  if (!deps.files) {
    throw new ContainerFilesError(
      'Container file provider is not available',
      503,
    );
  }
  return { jobId, files: deps.files };
}

function sendFilesError(res: Response, error: unknown): void {
  const status = knownErrorStatus(error);
  const message =
    status !== undefined && error instanceof Error
      ? error.message
      : 'Could not complete container file operation';
  if (!res.headersSent) {
    for (const header of DOWNLOAD_RESPONSE_HEADERS) {
      res.removeHeader(header);
    }
    res.status(status ?? 502).json({ error: message });
  } else {
    res.destroy();
  }
}

async function handleJsonFileRequest<T extends object>(
  req: JobRuntimeRequest,
  res: Response,
  action: (
    files: ContainerFilesPort,
    jobId: string,
  ) => Promise<{ status?: number; body: T }>,
): Promise<void> {
  try {
    const { jobId, files } = resolveActiveFilesPort(req);
    const result = await action(files, jobId);
    res.status(result.status ?? 200).json(result.body);
  } catch (error) {
    sendFilesError(res, error);
  }
}

export function getFilesInfoRoute(req: JobRuntimeRequest, res: Response) {
  return handleJsonFileRequest(req, res, async (files, jobId) => ({
    body: await files.info(jobId, { op: queryString(req.query.op) }),
  }));
}

export function getFilesListRoute(req: JobRuntimeRequest, res: Response) {
  return handleJsonFileRequest(req, res, async (files, jobId) => {
    const op = queryString(req.query.op);
    const path = queryString(req.query.path) ?? '/';
    const limit = parseOptionalInt(req.query.limit, 'limit', 1);
    const includeChanges = queryBoolean(req.query.changes, false);
    const fresh = queryBoolean(req.query.fresh);
    return {
      body: await files.list(jobId, { op, path, limit, includeChanges, fresh }),
    };
  });
}

export function getFilesStatRoute(req: JobRuntimeRequest, res: Response) {
  return handleJsonFileRequest(req, res, async (files, jobId) => {
    const op = queryString(req.query.op);
    const path = queryString(req.query.path);
    if (!path) throw new ContainerFilesError('Expected path query parameter', 400);
    return { body: { entry: await files.stat(jobId, { op, path }) } };
  });
}

export function getFilesChangesRoute(req: JobRuntimeRequest, res: Response) {
  return handleJsonFileRequest(req, res, async (files, jobId) => {
    const op = queryString(req.query.op);
    const fresh = queryBoolean(req.query.fresh, false);
    const prefix = queryString(req.query.prefix);
    const limit = parseOptionalInt(req.query.limit, 'limit', 1);
    return { body: await files.changes(jobId, { op, fresh, prefix, limit }) };
  });
}

export function createPostFilesDownloadTokenRoute(tokens: DownloadTokenStore) {
  return function postFilesDownloadTokenRoute(
    req: JobRuntimeRequest<
      Record<string, string>,
      { op?: unknown; path?: unknown; disposition?: unknown; maxBytes?: unknown }
    >,
    res: Response,
  ) {
    return handleJsonFileRequest(req, res, async (files, jobId) => {
      const op = queryString(req.body?.op);
      const path = normalizeContainerPath(req.body?.path, 'path');
      const disposition = parseDisposition(req.body?.disposition);
      const maxBytes = parseOptionalInt(req.body?.maxBytes, 'maxBytes');
      assertDownloadablePath(path);
      await files.stat(jobId, { op, path });
      const issued = tokens.issue({ jobId, op, path, disposition, maxBytes });
      return { status: 201, body: issued };
    });
  };
}

export async function getFilesDownloadRoute(
  req: JobRuntimeRequest,
  res: Response,
): Promise<void> {
  let clientClosed = false;
  let activeStream: { destroyed: boolean; destroy: () => void } | undefined;
  res.on('close', () => {
    if (res.writableEnded) return;
    clientClosed = true;
    if (activeStream && !activeStream.destroyed) activeStream.destroy();
  });

  try {
    const { jobId, files } = resolveActiveFilesPort(req);
    const params = resolveDownloadParams(req);
    const download = await files.download(jobId, params);
    activeStream = download.stream;

    if (clientClosed || res.destroyed) {
      if (!download.stream.destroyed) download.stream.destroy();
      return;
    }

    setDownloadHeaders(res, download);
    download.stream.on('error', (error) => sendFilesError(res, error));
    download.stream.pipe(res);
  } catch (error) {
    sendFilesError(res, error);
  }
}

export function putFilesUploadRoute(req: JobRuntimeRequest, res: Response) {
  return handleJsonFileRequest(req, res, async (files, jobId) => {
    const op = queryString(req.query.op);
    const path = queryString(req.query.path);
    if (!path) throw new ContainerFilesError('Expected path query parameter', 400);

    const overwrite = queryBoolean(req.query.overwrite, false);
    const contentLength = parseContentLength(req.headers['content-length']);
    const result = await files.upload(jobId, {
      op,
      path,
      content: req,
      contentLength,
      overwrite,
    });
    return { status: 201, body: { uploaded: true, ...result } };
  });
}

export function postFilesMkdirRoute(
  req: JobRuntimeRequest<
    Record<string, string>,
    { op?: unknown; path?: unknown; recursive?: unknown }
  >,
  res: Response,
) {
  return handleJsonFileRequest(req, res, async (files, jobId) => {
    const op = queryString(req.body?.op);
    const path = normalizeContainerPath(req.body?.path, 'path');
    const recursive = bodyBoolean(req.body?.recursive, 'recursive', false);
    const result = await files.mkdir(jobId, { op, path, recursive });
    return { status: 201, body: { created: true, ...result } };
  });
}

export function postFilesMoveRoute(
  req: JobRuntimeRequest<
    Record<string, string>,
    { op?: unknown; from?: unknown; to?: unknown; overwrite?: unknown }
  >,
  res: Response,
) {
  return handleJsonFileRequest(req, res, async (files, jobId) => {
    const op = queryString(req.body?.op);
    const from = normalizeContainerPath(req.body?.from, 'from');
    const to = normalizeContainerPath(req.body?.to, 'to');
    const overwrite = bodyBoolean(req.body?.overwrite, 'overwrite', false);
    const result = await files.move(jobId, { op, from, to, overwrite });
    return { body: { moved: true, ...result } };
  });
}

export function deleteFilesRoute(req: JobRuntimeRequest, res: Response) {
  return handleJsonFileRequest(req, res, async (files, jobId) => {
    const op = queryString(req.query.op);
    const path = queryString(req.query.path);
    if (!path) throw new ContainerFilesError('Expected path query parameter', 400);
    const recursive = queryBoolean(req.query.recursive, false);
    const result = await files.remove(jobId, { op, path, recursive });
    return { body: { deleted: true, ...result } };
  });
}

function resolveDownloadParams(req: JobRuntimeRequest): {
  op?: string;
  path: string;
  disposition: DownloadDisposition;
  maxBytes?: number;
} {
  const grant = req.jobRuntime?.fileDownloadGrant;
  if (grant) {
    return {
      op: grant.op,
      path: grant.path,
      disposition: grant.disposition ?? 'attachment',
      maxBytes: grant.maxBytes,
    };
  }
  const path = queryString(req.query.path);
  if (!path) {
    throw new ContainerFilesError('Expected path query parameter', 400);
  }
  return {
    op: queryString(req.query.op),
    path,
    disposition: parseDisposition(req.query.disposition),
    maxBytes: parseOptionalInt(req.query.maxBytes, 'maxBytes'),
  };
}

function setDownloadHeaders(
  res: Response,
  download: Awaited<ReturnType<ContainerFilesPort['download']>>,
): void {
  res.setHeader('Content-Type', download.contentType);
  res.setHeader(
    'Content-Disposition',
    formatContentDisposition(download.filename, download.disposition),
  );
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  if (download.size !== undefined) {
    res.setHeader('Content-Length', String(download.size));
  }
  if (download.truncated !== undefined) {
    res.setHeader('X-File-Truncated', String(download.truncated));
  }
  if (download.totalSize !== undefined) {
    res.setHeader('X-File-Total-Size', String(download.totalSize));
  }
}
