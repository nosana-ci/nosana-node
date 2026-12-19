import { EventEmitter } from 'events';
import { PassThrough, Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDownloadTokenStore } from '../files/downloadTokens.js';
import { ContainerFilesError, type ContainerFilesPort } from '../files/types.js';
import type { JobRuntimeDeps } from '../types.js';
import { JobRuntimeServer } from '../../server.js';

const JOB = 'JobAddr1111111111111111111111111111111111111';
const PROJECT = '11111111111111111111111111111111';
const GOOD_AUTH = 'signed-by-owner';

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('Container file routes on JobRuntimeServer', () => {
  let server: JobRuntimeServer;
  let base: string;
  let now: number;
  let flow: { id: string; state: { status: string } } | undefined;
  let files: {
    info: ReturnType<typeof vi.fn>;
    list: ReturnType<typeof vi.fn>;
    stat: ReturnType<typeof vi.fn>;
    changes: ReturnType<typeof vi.fn>;
    download: ReturnType<typeof vi.fn>;
    upload: ReturnType<typeof vi.fn>;
    mkdir: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
    move: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    now = 1_000_000;
    flow = { id: JOB, state: { status: 'running' } };
    files = {
      info: vi.fn(async () => ({
        workingDir: '/workspace',
        user: 'root',
        mounts: [
          {
            destination: '/mnt/nosana/volumes/datasets',
            type: 'bind',
            readonly: false,
          },
        ],
      })),
      list: vi.fn(async () => ({
        path: '/app',
        truncated: false,
        entries: [
          {
            name: 'main.py',
            path: '/app/main.py',
            type: 'file',
            size: 120,
            mode: '0644',
            mtime: '2026-12-17T12:00:00.000Z',
            change: 'modified',
          },
        ],
      })),
      stat: vi.fn(async () => ({
        name: 'main.py',
        path: '/app/main.py',
        type: 'file',
        size: 120,
        mode: '0644',
        mtime: '2026-12-17T12:00:00.000Z',
      })),
      changes: vi.fn(async () => ({
        changes: [{ path: '/app/main.py', kind: 'modified' }],
        truncated: false,
      })),
      download: vi.fn(async (_jobId, opts) => ({
        kind: 'file',
        filename: 'main.py',
        contentType:
          opts.disposition === 'inline'
            ? 'text/plain; charset=utf-8'
            : 'application/octet-stream',
        disposition: opts.disposition ?? 'attachment',
        size: opts.maxBytes !== undefined ? 5 : 11,
        ...(opts.maxBytes !== undefined
          ? { truncated: true, totalSize: 11 }
          : {}),
        stream: Readable.from([
          Buffer.from(opts.maxBytes !== undefined ? 'print' : 'print("hi")'),
        ]),
      })),
      upload: vi.fn(async (_jobId, input) => {
        const body = await collect(input.content);
        return { path: input.path, bytesWritten: body.length };
      }),
      mkdir: vi.fn(async (_jobId, { path }) => ({ path })),
      remove: vi.fn(async (_jobId, { path }) => ({ path })),
      move: vi.fn(async (_jobId, { from, to }) => ({ from, to })),
    };

    const deps: JobRuntimeDeps = {
      flows: {
        getFlow: (id: string) => (id === JOB ? flow : undefined),
        getFlowState: () => undefined,
      } as never,
      tasks: { get: () => undefined },
      chainJobs: {
        get: async () => ({ project: PROJECT, timeout: 3600, node: 'node' }),
      },
      auth: {
        validate: (header: string) => header === GOOD_AUTH,
        validateHeaders: (headers) => headers.authorization === GOOD_AUTH,
      },
      events: new EventEmitter(),
      files: files as unknown as ContainerFilesPort,
      fileDownloadTokens: createDownloadTokenStore({
        ttlMs: 60_000,
        now: () => now,
      }),
    };

    server = new JobRuntimeServer(deps, JOB);
    const port = await server.listen(0);
    base = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await server.close();
  });

  it('serves /files* flat on the Job API only and returns 404 under /job/<jobAddress>', async () => {
    const listRes = await fetch(
      `${base}/files?op=trainer&path=/app&limit=50&changes=true&fresh=true`,
      { headers: { authorization: GOOD_AUTH } },
    );
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({
      path: '/app',
      entries: [{ name: 'main.py', change: 'modified' }],
    });
    expect(files.list).toHaveBeenCalledWith(JOB, {
      op: 'trainer',
      path: '/app',
      limit: 50,
      includeChanges: true,
      fresh: true,
    });

    expect(
      (
        await fetch(`${base}/job/${JOB}/files`, {
          headers: { authorization: GOOD_AUTH },
        })
      ).status,
    ).toBe(404);
    expect(
      (await fetch(`${base}/files`, { headers: { authorization: 'forged' } }))
        .status,
    ).toBe(401);
  });

  it('supports stat, changes, mkdir, move, and delete with owner auth', async () => {
    const statRes = await fetch(`${base}/files/stat?path=/app/main.py`, {
      headers: { authorization: GOOD_AUTH },
    });
    expect(statRes.status).toBe(200);
    expect(await statRes.json()).toMatchObject({
      entry: { name: 'main.py' },
    });

    const changesRes = await fetch(
      `${base}/files/changes?op=trainer&prefix=/app&limit=10&fresh=true`,
      { headers: { authorization: GOOD_AUTH } },
    );
    expect(changesRes.status).toBe(200);
    expect(await changesRes.json()).toEqual({
      changes: [{ path: '/app/main.py', kind: 'modified' }],
      truncated: false,
    });
    expect(files.changes).toHaveBeenCalledWith(JOB, {
      op: 'trainer',
      fresh: true,
      prefix: '/app',
      limit: 10,
    });

    // mkdir rejects string "false" for recursive (must be boolean) and defaults to false.
    const badMkdir = await fetch(`${base}/files/mkdir`, {
      method: 'POST',
      headers: {
        authorization: GOOD_AUTH,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ path: '/app/out', recursive: 'false' }),
    });
    expect(badMkdir.status).toBe(400);

    const mkdirRes = await fetch(`${base}/files/mkdir`, {
      method: 'POST',
      headers: {
        authorization: GOOD_AUTH,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ op: 'trainer', path: '/app/out', recursive: true }),
    });
    expect(mkdirRes.status).toBe(201);
    expect(await mkdirRes.json()).toEqual({ created: true, path: '/app/out' });

    const moveRes = await fetch(`${base}/files/move`, {
      method: 'POST',
      headers: {
        authorization: GOOD_AUTH,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: '/app/a.txt',
        to: '/app/b.txt',
        overwrite: true,
      }),
    });
    expect(moveRes.status).toBe(200);
    expect(await moveRes.json()).toEqual({
      moved: true,
      from: '/app/a.txt',
      to: '/app/b.txt',
    });
    expect(files.move).toHaveBeenCalledWith(JOB, {
      op: undefined,
      from: '/app/a.txt',
      to: '/app/b.txt',
      overwrite: true,
    });

    const delRes = await fetch(
      `${base}/files?op=trainer&path=/app/out&recursive=true`,
      { method: 'DELETE', headers: { authorization: GOOD_AUTH } },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, path: '/app/out' });
    expect(files.remove).toHaveBeenCalledWith(JOB, {
      op: 'trainer',
      path: '/app/out',
      recursive: true,
    });
  });

  it('issues single-use download tokens for native browser downloads without Authorization header', async () => {
    const tokenRes = await fetch(`${base}/files/download-token`, {
      method: 'POST',
      headers: {
        authorization: GOOD_AUTH,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ op: 'trainer', path: '/app/main.py' }),
    });
    expect(tokenRes.status).toBe(201);
    const { token } = (await tokenRes.json()) as { token: string };

    // Download using only ?token= (no Authorization header) and attempt to override path/op.
    const dlRes = await fetch(
      `${base}/files/download?token=${encodeURIComponent(token)}&path=/etc/shadow&op=other`,
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-disposition')).toContain('filename="main.py"');
    expect(dlRes.headers.get('cache-control')).toBe('no-store');
    expect(await dlRes.text()).toBe('print("hi")');
    // Must honor the token's grant, not query overrides.
    expect(files.download).toHaveBeenCalledWith(JOB, {
      op: 'trainer',
      path: '/app/main.py',
      disposition: 'attachment',
      maxBytes: undefined,
    });

    // Token is single-use: second download fails with 401.
    const replay = await fetch(
      `${base}/files/download?token=${encodeURIComponent(token)}`,
    );
    expect(replay.status).toBe(401);

    // Expired token also fails with 401.
    const tokenRes2 = await fetch(`${base}/files/download-token`, {
      method: 'POST',
      headers: {
        authorization: GOOD_AUTH,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ path: '/app/main.py' }),
    });
    const { token: token2 } = (await tokenRes2.json()) as { token: string };
    now += 61_000;
    expect(
      (await fetch(`${base}/files/download?token=${encodeURIComponent(token2)}`))
        .status,
    ).toBe(401);
  });

  it('streams raw PUT /files/upload bodies intact even when Content-Type is application/json', async () => {
    const rawJson = '{"key": "value", "nested": [1, 2, 3]}';
    const res = await fetch(`${base}/files/upload?op=trainer&path=/app/config.json`, {
      method: 'PUT',
      headers: {
        authorization: GOOD_AUTH,
        'content-type': 'application/json',
      },
      body: rawJson,
    });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      uploaded: true,
      path: '/app/config.json',
      bytesWritten: Buffer.byteLength(rawJson),
    });
    expect(files.upload).toHaveBeenCalledWith(
      JOB,
      expect.objectContaining({
        op: 'trainer',
        path: '/app/config.json',
        contentLength: Buffer.byteLength(rawJson),
      }),
    );
  });

  it('returns 404 when job is finished and maps domain error statuses cleanly', async () => {
    files.stat.mockRejectedValueOnce(
      new ContainerFilesError('Path not found: /nope', 404),
    );
    const missing = await fetch(`${base}/files/stat?path=/nope`, {
      headers: { authorization: GOOD_AUTH },
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Path not found: /nope' });

    flow = { id: JOB, state: { status: 'success' } };
    const finished = await fetch(`${base}/files`, {
      headers: { authorization: GOOD_AUTH },
    });
    expect(finished.status).toBe(404);
    expect(await finished.json()).toEqual({ error: 'Could not find active job' });
  });

  it('serves GET /files/info and inline preview headers on GET /files/download', async () => {
    const infoRes = await fetch(`${base}/files/info?op=trainer`, {
      headers: { authorization: GOOD_AUTH },
    });
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toEqual({
      workingDir: '/workspace',
      user: 'root',
      mounts: [
        {
          destination: '/mnt/nosana/volumes/datasets',
          type: 'bind',
          readonly: false,
        },
      ],
    });
    expect(
      (
        await fetch(`${base}/job/${JOB}/files/info`, {
          headers: { authorization: GOOD_AUTH },
        })
      ).status,
    ).toBe(404);

    const previewRes = await fetch(
      `${base}/files/download?op=trainer&path=/app/main.py&disposition=inline&maxBytes=5`,
      { headers: { authorization: GOOD_AUTH } },
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('content-disposition')).toContain(
      'inline; filename="main.py"',
    );
    expect(previewRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(previewRes.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'",
    );
    expect(previewRes.headers.get('x-file-truncated')).toBe('true');
    expect(previewRes.headers.get('x-file-total-size')).toBe('11');
    expect(await previewRes.text()).toBe('print');
  });

  it('strips download headers on pre-body stream error and destroys stream on pre-download client abort', async () => {
    // 1. Stream fails before emitting any byte -> clean JSON 502 with no attachment header.
    files.download.mockImplementationOnce(async () => {
      const failing = new Readable({
        read() {
          this.destroy(new Error('boom before first byte'));
        },
      });
      return {
        kind: 'file',
        filename: 'broken.bin',
        contentType: 'application/octet-stream',
        disposition: 'attachment',
        size: 100,
        stream: failing,
      };
    });
    const errRes = await fetch(`${base}/files/download?path=/app/broken.bin`, {
      headers: { authorization: GOOD_AUTH },
    });
    expect(errRes.status).toBe(502);
    expect(errRes.headers.get('content-disposition')).toBeNull();
    expect(errRes.headers.get('content-type')).toContain('application/json');
    expect(await errRes.json()).toEqual({
      error: 'Could not complete container file operation',
    });

    // 2. Client aborts while files.download() is still pending -> resolved stream is destroyed.
    let releaseDownload!: () => void;
    const downloadStream = new PassThrough();
    files.download.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseDownload = () =>
            resolve({
              kind: 'file',
              filename: 'slow.bin',
              contentType: 'application/octet-stream',
              disposition: 'attachment',
              size: 10,
              stream: downloadStream,
            });
        }),
    );

    const ac = new AbortController();
    const abortedFetch = fetch(`${base}/files/download?path=/app/slow.bin`, {
      headers: { authorization: GOOD_AUTH },
      signal: ac.signal,
    }).catch(() => undefined);

    await vi.waitFor(() => expect(releaseDownload).toBeDefined());
    ac.abort();
    await abortedFetch;
    // Allow server 'close' event to fire, then resolve download.
    await new Promise((r) => setTimeout(r, 20));
    releaseDownload();
    await vi.waitFor(() => expect(downloadStream.destroyed).toBe(true));
  });
});
