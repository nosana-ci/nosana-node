import { PassThrough, Readable } from 'stream';
import { gunzipSync } from 'zlib';
import { describe, expect, it, vi } from 'vitest';

import {
  JOB,
  fakeDocker,
  frame,
  opListing,
} from '../../runtime/__tests__/fakeDocker.js';
import { createRuntimeFiles } from '../runtimeFiles.js';
import { createSingleFileTarStream } from '../tarStream.js';

function encodePathStat(stat: {
  name: string;
  size: number;
  mode: number;
  mtime?: string;
  linkTarget?: string;
}) {
  return {
    headers: {
      'x-docker-container-path-stat': Buffer.from(
        JSON.stringify({
          mtime: '2026-12-17T12:00:00Z',
          linkTarget: '',
          ...stat,
        }),
        'utf8',
      ).toString('base64'),
    },
    resume: vi.fn(),
  };
}

function mockExec(stdout: Buffer | string, exitCode = 0, stderr = '') {
  return {
    start: vi.fn(async () => {
      const stream = new PassThrough();
      const chunks: Buffer[] = [];
      const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
      if (outBuf.length > 0) chunks.push(frameBuffer(outBuf, 1));
      if (stderr.length > 0) chunks.push(frame(stderr, 2));
      stream.end(Buffer.concat(chunks));
      return stream;
    }),
    inspect: vi.fn(async () => ({ Running: false, ExitCode: exitCode })),
  };
}

function frameBuffer(payload: Buffer, streamType: 1 | 2): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt8(streamType, 0);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('createRuntimeFiles', () => {
  it('lists directories and merges container diff badges onto files and parent folders', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'trainer')];
    const container = docker.getContainer('c1');

    const listingStdout = Buffer.from(
      [
        'E',
        '41ed 4096 1700000000',
        'checkpoints',
        '',
        'E',
        '81a4 42 1700000001',
        'train.py',
        '',
        'E',
        '81a4 10 1700000002',
        'new.log',
        '',
        '',
      ].join('\0'),
    );
    container.exec.mockResolvedValue(mockExec(listingStdout));
    container.changes.mockResolvedValue([
      { Path: '/app/new.log', Kind: 1 },
      { Path: '/app/checkpoints/epoch-1.pt', Kind: 1 },
      { Path: '/app/deleted.tmp', Kind: 2 },
    ]);

    const files = createRuntimeFiles(client);
    const result = await files.list(JOB, {
      op: 'trainer',
      path: '/app',
      includeChanges: true,
    });

    expect(docker.listContainersByLabels).toHaveBeenCalledWith([
      `com.nosana.job=${JOB}`,
      'com.nosana.op=trainer',
    ]);
    expect(result.entries).toEqual([
      expect.objectContaining({
        name: 'checkpoints',
        path: '/app/checkpoints',
        type: 'directory',
        change: 'modified',
      }),
      expect.objectContaining({
        name: 'new.log',
        path: '/app/new.log',
        type: 'file',
        change: 'added',
      }),
      expect.objectContaining({
        name: 'train.py',
        path: '/app/train.py',
        type: 'file',
      }),
    ]);
    expect(result.entries[2].change).toBeUndefined();
  });

  it('stats a container path via infoArchive and maps 404 cleanly', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'worker')];
    const container = docker.getContainer('c1');
    const infoRes = encodePathStat({
      name: 'model.bin',
      size: 1024,
      mode: 0o640,
    });
    container.infoArchive.mockResolvedValueOnce(infoRes);

    const files = createRuntimeFiles(client);
    const stat = await files.stat(JOB, { path: '/app/model.bin' });
    expect(stat).toEqual({
      name: 'model.bin',
      path: '/app/model.bin',
      type: 'file',
      size: 1024,
      mode: '0640',
      mtime: '2026-12-17T12:00:00.000Z',
    });
    expect(infoRes.resume).toHaveBeenCalled();

    container.infoArchive.mockRejectedValueOnce(
      Object.assign(new Error('not found'), { statusCode: 404 }),
    );
    await expect(
      files.stat(JOB, { path: '/app/missing.bin' }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('downloads regular files unwrapped, directories as .tar.gz, and resolves symlinks safely', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'worker')];
    const container = docker.getContainer('c1');
    const files = createRuntimeFiles(client);

    // 1. Regular file via symlink
    const payload = Buffer.from('weights-data-123');
    container.infoArchive
      .mockResolvedValueOnce(
        encodePathStat({
          name: 'latest.bin',
          size: 0,
          mode: 0x08000000 | 0o777,
          linkTarget: './v2/weights.bin',
        }),
      )
      .mockResolvedValueOnce(
        encodePathStat({
          name: 'weights.bin',
          size: payload.length,
          mode: 0o644,
        }),
      );
    container.getArchive.mockResolvedValueOnce(
      createSingleFileTarStream({
        name: 'weights.bin',
        size: payload.length,
        content: Readable.from([payload]),
        maxBytes: 1024,
      }),
    );

    const fileDl = await files.download(JOB, { path: '/app/latest.bin' });
    expect(fileDl.kind).toBe('file');
    expect(fileDl.filename).toBe('latest.bin');
    expect(fileDl.size).toBe(payload.length);
    expect(await collect(fileDl.stream)).toEqual(payload);
    expect(container.getArchive).toHaveBeenCalledWith({
      path: '/app/v2/weights.bin',
    });

    // 2. Directory download streams gzipped tar
    const rawTar = await collect(
      createSingleFileTarStream({
        name: 'logs/app.log',
        size: 4,
        content: Readable.from([Buffer.from('test')]),
        maxBytes: 1024,
      }),
    );
    container.infoArchive.mockResolvedValueOnce(
      encodePathStat({
        name: 'logs',
        size: 4096,
        mode: 0x80000000 | 0o755,
      }),
    );
    container.getArchive.mockResolvedValueOnce(Readable.from([rawTar]));

    const dirDl = await files.download(JOB, { path: '/app/logs' });
    expect(dirDl.kind).toBe('directory');
    expect(dirDl.filename).toBe('logs.tar.gz');
    expect(dirDl.contentType).toBe('application/gzip');
    const gzipped = await collect(dirDl.stream);
    expect(gunzipSync(gzipped)).toEqual(rawTar);

    // 3. Symlink targeting /dev/zero is refused with 403
    container.infoArchive.mockResolvedValueOnce(
      encodePathStat({
        name: 'trap',
        size: 0,
        mode: 0x08000000 | 0o777,
        linkTarget: '/dev/zero',
      }),
    );
    await expect(
      files.download(JOB, { path: '/app/trap' }),
    ).rejects.toMatchObject({ status: 403 });

    // 4. Special file (FIFO) is refused with 400
    container.infoArchive.mockResolvedValueOnce(
      encodePathStat({
        name: 'myfifo',
        size: 0,
        mode: 0x02000000 | 0o600,
      }),
    );
    await expect(
      files.download(JOB, { path: '/app/myfifo' }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('streams uploads both with Content-Length and chunked without Content-Length', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'worker')];
    const container = docker.getContainer('c1');
    container.inspect.mockResolvedValue({ Config: { User: '1000:1001' }, Mounts: [] });

    const uploadedTars: Buffer[] = [];
    container.putArchive.mockImplementation(async (stream: Readable) => {
      uploadedTars.push(await collect(stream));
    });

    const files = createRuntimeFiles(client, { maxUploadBytes: 1024 });

    // Known Content-Length: direct zero-buffer tar stream (target does not exist yet)
    container.infoArchive
      .mockResolvedValueOnce(
        encodePathStat({ name: 'app', size: 4096, mode: 0x80000000 | 0o755 }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('not found'), { statusCode: 404 }),
      );
    const body1 = Buffer.from('{"hello":"world"}');
    const res1 = await files.upload(JOB, {
      path: '/app/config.json',
      content: Readable.from([body1]),
      contentLength: body1.length,
    });
    expect(res1).toEqual({ path: '/app/config.json', bytesWritten: body1.length });
    expect(container.putArchive).toHaveBeenLastCalledWith(expect.anything(), {
      path: '/app',
      noOverwriteDirNonDir: 'true',
    });
    expect(uploadedTars[0].includes(body1)).toBe(true);

    // Existing file rejected with 409 when overwrite is false (default)
    container.infoArchive
      .mockResolvedValueOnce(
        encodePathStat({ name: 'app', size: 4096, mode: 0x80000000 | 0o755 }),
      )
      .mockResolvedValueOnce(
        encodePathStat({ name: 'config.json', size: 10, mode: 0o644 }),
      );
    await expect(
      files.upload(JOB, {
        path: '/app/config.json',
        content: Readable.from([body1]),
        contentLength: body1.length,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Unknown Content-Length (chunked) + symlinked parent dir (/var/run -> /run) + overwrite=true
    container.infoArchive
      .mockResolvedValueOnce(encodePathStat({ name: 'var', size: 0, mode: 0x80000000 }))
      .mockResolvedValueOnce(
        encodePathStat({
          name: 'run',
          size: 0,
          mode: 0x08000000 | 0o777,
          linkTarget: '/run',
        }),
      )
      .mockResolvedValueOnce(
        encodePathStat({ name: 'run', size: 4096, mode: 0x80000000 | 0o755 }),
      )
      .mockResolvedValueOnce(
        encodePathStat({ name: 'chunked.txt', size: 5, mode: 0o644 }),
      );
    const body2 = Buffer.from('chunked-upload-bytes');
    const res2 = await files.upload(JOB, {
      path: '/var/run/chunked.txt',
      content: Readable.from([body2.subarray(0, 7), body2.subarray(7)]),
      overwrite: true,
    });
    expect(res2).toEqual({
      path: '/var/run/chunked.txt',
      bytesWritten: body2.length,
    });
    expect(container.putArchive).toHaveBeenLastCalledWith(expect.anything(), {
      path: '/run',
      noOverwriteDirNonDir: 'true',
    });
    expect(uploadedTars[1].includes(body2)).toBe(true);

    // Oversized upload rejected immediately with 413
    await expect(
      files.upload(JOB, {
        path: '/app/huge.bin',
        content: Readable.from([]),
        contentLength: 2048,
      }),
    ).rejects.toMatchObject({ status: 413 });
  });

  it('executes mkdir, remove, and move via argv arrays and maps distroless/permission errors', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'worker')];
    const container = docker.getContainer('c1');
    const files = createRuntimeFiles(client);

    const dir = encodePathStat({ name: 'app', size: 0, mode: 0x80000000 });
    container.infoArchive.mockResolvedValue(dir);
    container.exec.mockResolvedValueOnce(mockExec('', 0));
    await expect(
      files.mkdir(JOB, { path: '/app/nested/dir', recursive: true }),
    ).resolves.toEqual({ path: '/app/nested/dir' });
    expect(container.exec).toHaveBeenLastCalledWith(
      expect.objectContaining({
        Cmd: ['mkdir', '-p', '--', '/app/nested/dir'],
        Tty: false,
      }),
    );

    container.exec.mockResolvedValueOnce(mockExec('', 0));
    await expect(
      files.remove(JOB, { path: '/app/old', recursive: true }),
    ).resolves.toEqual({ path: '/app/old' });
    expect(container.exec).toHaveBeenLastCalledWith(
      expect.objectContaining({ Cmd: ['rm', '-rf', '--', '/app/old'] }),
    );

    container.infoArchive.mockResolvedValueOnce(dir).mockResolvedValueOnce(dir).mockRejectedValueOnce(
      Object.assign(new Error('not found'), { statusCode: 404 }),
    );
    container.exec.mockResolvedValueOnce(mockExec('', 0));
    await expect(
      files.move(JOB, { from: '/app/a.txt', to: '/app/b.txt' }),
    ).resolves.toEqual({ from: '/app/a.txt', to: '/app/b.txt' });
    expect(container.exec).toHaveBeenLastCalledWith(
      expect.objectContaining({ Cmd: ['mv', '--', '/app/a.txt', '/app/b.txt'] }),
    );

    // Move onto existing file fails with 409 unless overwrite=true; existing dir always 409
    container.infoArchive.mockResolvedValueOnce(dir).mockResolvedValueOnce(dir).mockResolvedValueOnce(
      encodePathStat({ name: 'b.txt', size: 1, mode: 0o644 }),
    );
    await expect(
      files.move(JOB, { from: '/app/a.txt', to: '/app/b.txt' }),
    ).rejects.toMatchObject({ status: 409 });

    container.infoArchive.mockResolvedValueOnce(dir).mockResolvedValueOnce(dir).mockResolvedValueOnce(
      encodePathStat({ name: 'dest', size: 4096, mode: 0x80000000 | 0o755 }),
    );
    await expect(
      files.move(JOB, { from: '/app/a.txt', to: '/app/dest', overwrite: true }),
    ).rejects.toMatchObject({ status: 409 });

    // Distroless container missing POSIX tools maps to 501
    container.exec.mockResolvedValueOnce(
      mockExec('', 127, 'OCI runtime exec failed: executable file not found'),
    );
    await expect(files.mkdir(JOB, { path: '/app/x' })).rejects.toMatchObject({
      status: 501,
    });

    // Protected paths never even invoke exec
    await expect(files.remove(JOB, { path: '/' })).rejects.toMatchObject({
      status: 403,
    });
  });

  it('returns 404 when no running container and 409 when multiple ops lack an op selector', async () => {
    const { client, state } = fakeDocker();
    const files = createRuntimeFiles(client);

    await expect(files.changes(JOB, {})).rejects.toMatchObject({ status: 404 });

    state.listing = [opListing('c1', 'op-a'), opListing('c2', 'op-b')];
    await expect(files.changes(JOB, {})).rejects.toMatchObject({ status: 409 });
  });

  it('returns workingDir and container-side mounts without leaking host Source paths', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'trainer')];
    const container = docker.getContainer('c1');
    container.inspect.mockResolvedValueOnce({
      Config: { WorkingDir: '/workspace/' },
      Mounts: [
        {
          Type: 'bind',
          Source: '/var/lib/nosana/secret-host-path',
          Destination: '/mnt/nosana/volumes/datasets/',
          RW: false,
        },
        {
          Type: 'volume',
          Source: '/var/lib/docker/volumes/v1/_data',
          Destination: '/data',
          RW: true,
        },
      ],
    });

    const files = createRuntimeFiles(client);
    const info = await files.info(JOB, { op: 'trainer' });
    expect(info).toEqual({
      workingDir: '/workspace',
      user: 'root',
      mounts: [
        { destination: '/data', type: 'volume', readonly: false },
        {
          destination: '/mnt/nosana/volumes/datasets',
          type: 'bind',
          readonly: true,
        },
      ],
    });
    expect(JSON.stringify(info)).not.toContain('secret-host-path');
  });

  it('caches container.changes() for the TTL and invalidates on mutations or fresh=true', async () => {
    let now = 1_000;
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'trainer')];
    const container = docker.getContainer('c1');
    container.changes.mockResolvedValue([{ Path: '/app/a.txt', Kind: 1 }]);

    const files = createRuntimeFiles(client, {
      changesCacheTtlMs: 5_000,
      now: () => now,
    });

    await files.changes(JOB, { op: 'trainer' });
    await files.changes(JOB, { op: 'trainer' });
    expect(container.changes).toHaveBeenCalledTimes(1);

    // Explicit refresh bypasses cache.
    await files.changes(JOB, { op: 'trainer', fresh: true });
    expect(container.changes).toHaveBeenCalledTimes(2);

    container.infoArchive.mockResolvedValue(encodePathStat({ name: 'app', size: 0, mode: 0x80000000 }));
    // Mutation invalidates cache immediately.
    container.exec.mockResolvedValueOnce(mockExec('', 0));
    await files.mkdir(JOB, { op: 'trainer', path: '/app/new-dir' });
    await files.changes(JOB, { op: 'trainer' });
    expect(container.changes).toHaveBeenCalledTimes(3);

    // Expiry refreshes cache.
    now += 6_000;
    await files.changes(JOB, { op: 'trainer' });
    expect(container.changes).toHaveBeenCalledTimes(4);
  });

  it('supports inline preview with maxBytes truncation and safe MIME types', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'worker')];
    const container = docker.getContainer('c1');
    const fullBody = Buffer.from('<html><script>alert(1)</script></html>');
    container.infoArchive.mockResolvedValueOnce(
      encodePathStat({
        name: 'report.html',
        size: fullBody.length,
        mode: 0o644,
      }),
    );
    container.getArchive.mockResolvedValueOnce(
      createSingleFileTarStream({
        name: 'report.html',
        size: fullBody.length,
        content: Readable.from([fullBody]),
        maxBytes: 1024,
      }),
    );

    const files = createRuntimeFiles(client);
    const preview = await files.download(JOB, {
      path: '/app/report.html',
      disposition: 'inline',
      maxBytes: 10,
    });
    expect(preview.disposition).toBe('inline');
    expect(preview.contentType).toBe('text/plain; charset=utf-8');
    expect(preview.truncated).toBe(true);
    expect(preview.totalSize).toBe(fullBody.length);
    expect(preview.size).toBe(10);
    expect((await collect(preview.stream)).toString('utf8')).toBe('<html><scr');
  });

  it('refuses recursive delete or move crossing mounts and blocks readonly mounts', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'trainer')];
    const container = docker.getContainer('c1');
    container.inspect.mockResolvedValue({
      Config: { User: '' },
      Mounts: [
        {
          Type: 'bind',
          Destination: '/mnt/nosana/volumes/datasets',
          RW: true,
        },
        { Type: 'bind', Destination: '/etc/readonly', RW: false },
      ],
    });

    const files = createRuntimeFiles(client);

    // Ancestor of a mount cannot be recursively deleted or moved.
    await expect(
      files.remove(JOB, { path: '/mnt', recursive: true }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      files.move(JOB, { from: '/mnt/nosana', to: '/tmp/moved' }),
    ).rejects.toMatchObject({ status: 409 });

    // Inside a readonly mount is rejected with 403 up front.
    await expect(
      files.remove(JOB, { path: '/etc/readonly/file.conf' }),
    ).rejects.toMatchObject({ status: 403 });
    expect(container.exec).not.toHaveBeenCalled();
  });

  it('falls back to rmdir on non-recursive delete of an empty directory and retries exec inspect race', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'worker')];
    const container = docker.getContainer('c1');

    container.infoArchive.mockResolvedValue(encodePathStat({ name: 'app', size: 0, mode: 0x80000000 }));
    // First rm fails with "Is a directory", then rmdir succeeds after a Running:true inspect race.
    container.exec
      .mockResolvedValueOnce(mockExec('', 1, "rm: cannot remove '/app/empty': Is a directory"))
      .mockResolvedValueOnce({
        start: vi.fn(async () => {
          const s = new PassThrough();
          s.end();
          return s;
        }),
        inspect: vi
          .fn()
          .mockResolvedValueOnce({ Running: true, ExitCode: null })
          .mockResolvedValueOnce({ Running: false, ExitCode: 0 }),
      });

    const files = createRuntimeFiles(client);
    await expect(
      files.remove(JOB, { path: '/app/empty', recursive: false }),
    ).resolves.toEqual({ path: '/app/empty' });
    expect(container.exec).toHaveBeenLastCalledWith(
      expect.objectContaining({ Cmd: ['rmdir', '--', '/app/empty'] }),
    );
  });

  it('stops reading large listing streams early and sanitizes daemon errors', async () => {
    const { docker, client, state } = fakeDocker();
    state.listing = [opListing('c1', 'worker')];
    const container = docker.getContainer('c1');

    // Emit 5 GNU find records while limit=2: exec stream should stop early and truncate.
    const stream = new PassThrough();
    const record = (i: number) =>
      Buffer.from(
        ['G', '644 f - 10 1700000000', `file-${i}.txt`, '', ''].join('\0'),
      );
    container.exec.mockResolvedValueOnce({
      start: vi.fn(async () => {
        setImmediate(() => {
          for (let i = 0; i < 5; i++) {
            if (!stream.destroyed) stream.write(frameBuffer(record(i), 1));
          }
          if (!stream.destroyed) stream.end();
        });
        return stream;
      }),
      inspect: vi.fn(async () => ({ Running: false, ExitCode: 0 })),
    });

    const files = createRuntimeFiles(client);
    const listed = await files.list(JOB, { path: '/app', limit: 2 });
    expect(listed.truncated).toBe(true);
    expect(listed.entries).toHaveLength(2);
    expect(stream.destroyed).toBe(true);

    // Filter changes by prefix + limit.
    container.changes.mockResolvedValueOnce([
      { Path: '/app/a.txt', Kind: 1 },
      { Path: '/app/b.txt', Kind: 0 },
      { Path: '/tmp/other.txt', Kind: 1 },
    ]);
    const filtered = await files.changes(JOB, { prefix: '/app', limit: 1 });
    expect(filtered).toEqual({
      changes: [{ path: '/app/a.txt', kind: 'added' }],
      truncated: true,
    });

    // Daemon error messages containing host overlay2 paths must not leak to clients.
    container.infoArchive.mockRejectedValueOnce(
      Object.assign(
        new Error('open /var/lib/docker/overlay2/abc/merged/app: I/O error'),
        { statusCode: 500 },
      ),
    );
    await expect(files.stat(JOB, { path: '/app' })).rejects.toThrow(
      "Container archive operation failed for '/app'",
    );
    await expect(
      files.stat(JOB, { path: '/app' }).catch((e: Error) => e.message),
    ).resolves.not.toContain('overlay2');
  });
});

describe('file mutation policy', () => {
  function setup() {
    const { client, state, docker } = fakeDocker();
    state.listing = [opListing('c1', 'trainer')];
    const container = docker.getContainer('c1');
    const volumes = {
      list: vi.fn(async () => [
        {
          name: 'inputs',
          type: 's3' as const,
          ops: [{ id: 'trainer', target: '/inputs', readonly: true }],
        },
      ]),
    };
    container.inspect.mockResolvedValue({
      Config: { Labels: state.listing[0].Labels },
      Mounts: [],
    });
    container.infoArchive.mockResolvedValue(
      encodePathStat({ name: 'dir', mode: 0x80000000, size: 0 }),
    );
    const files = createRuntimeFiles(client, { volumes });
    return { container, files, volumes };
  }

  const writes: {
    action: string;
    run: (
      files: ReturnType<typeof createRuntimeFiles>,
      target: string,
    ) => Promise<unknown>;
  }[] = [
    {
      action: 'mkdir',
      run: (files, path) => files.mkdir(JOB, { path, recursive: true }),
    },
    {
      action: 'remove',
      run: (files, path) => files.remove(JOB, { path, recursive: true }),
    },
    {
      action: 'move source',
      run: (files, from) => files.move(JOB, { from, to: '/out' }),
    },
    {
      action: 'move destination',
      run: (files, to) => files.move(JOB, { from: '/other', to }),
    },
    {
      action: 'upload',
      run: (files, path) =>
        files.upload(JOB, { path, content: Readable.from([]) }),
    },
  ];

  it.each(writes)(
    'refuses $action when mount inspection is unavailable',
    async ({ run }) => {
      const { container, files, volumes } = setup();
      container.inspect.mockRejectedValueOnce(new Error('offline'));
      await expect(run(files, '/work/file')).rejects.toMatchObject({
        status: 502,
      });
      container.inspect.mockResolvedValueOnce({ Config: {} });
      await expect(run(files, '/work/file')).rejects.toMatchObject({
        status: 502,
      });
      volumes.list.mockRejectedValueOnce(new Error('offline'));
      await expect(run(files, '/work/file')).rejects.toMatchObject({
        status: 502,
      });
      expect(container.exec).not.toHaveBeenCalled();
      expect(container.putArchive).not.toHaveBeenCalled();
    },
  );

  it.each(writes)(
    'checks live mounts and resolved directories for $action',
    async ({ run }) => {
      const { container, files } = setup();
      await expect(run(files, '/inputs/file')).rejects.toMatchObject({
        status: 403,
      });
      for (const linkTarget of ['/sys', '/inputs']) {
        container.infoArchive.mockResolvedValueOnce(
          encodePathStat({
            name: 'alias',
            mode: 0x08000000,
            size: 0,
            linkTarget,
          }),
        );
        await expect(run(files, '/alias/child/file')).rejects.toMatchObject({
          status: 403,
        });
      }
      expect(container.exec).not.toHaveBeenCalled();
      expect(container.putArchive).not.toHaveBeenCalled();
    },
  );

  it('refuses to overwrite a link or special file by upload or move', async () => {
    const { files, container } = setup();
    for (const mode of [0x08000000, 0x02000000]) {
      container.infoArchive.mockResolvedValueOnce(
        encodePathStat({ name: 'entry', mode, size: 0 }),
      );
      await expect(
        files.upload(JOB, {
          path: '/entry',
          overwrite: true,
          content: Readable.from([]),
        }),
      ).rejects.toMatchObject({ status: 403 });
      container.infoArchive.mockResolvedValueOnce(
        encodePathStat({ name: 'entry', mode, size: 0 }),
      );
      await expect(
        files.move(JOB, {
          from: '/source',
          to: '/entry',
          overwrite: true,
        }),
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(container.putArchive).not.toHaveBeenCalled();
  });

  it('scopes live mounts to the inspected operation, including with no op selector', async () => {
    const { files, container } = setup();
    expect((await files.info(JOB, {})).mounts).toEqual([
      { destination: '/inputs', type: 's3', readonly: true },
    ]);
    container.inspect.mockResolvedValue({
      Config: { Labels: opListing('c1', 'other').Labels },
      Mounts: [],
    });
    expect((await files.info(JOB, {})).mounts).toEqual([]);
  });
});

describe('folder navigation', () => {
  it('shares concurrent listings, isolates badges, refreshes on expiry, write and explicit refresh', async () => {
    const { client, state, docker } = fakeDocker();
    state.listing = [opListing('c1', 'trainer')];
    const container = docker.getContainer('c1');
    container.exec.mockResolvedValue(mockExec('F\0f -\0a\0\0'));
    container.changes.mockResolvedValue([{ Path: '/app/a', Kind: 1 }]);
    let now = 0;
    const files = createRuntimeFiles(client, { now: () => now });
    const list = () => files.list(JOB, { path: '/app' });
    const [plain, decorated] = await Promise.all([
      list(),
      files.list(JOB, { path: '/app/', includeChanges: true }),
    ]);
    expect(decorated.entries[0].change).toBe('added');
    expect(plain.entries[0].change).toBeUndefined();
    await files.list(JOB, { path: '/other' });
    await list();
    expect(container.exec).toHaveBeenCalledTimes(2);
    await files.list(JOB, { path: '/app', limit: 10 });
    await files.list(JOB, { path: '/app', fresh: true });
    expect(container.exec).toHaveBeenCalledTimes(4);
    now += 6000;
    await list();
    expect(container.exec).toHaveBeenCalledTimes(5);
    await files.mkdir(JOB, { path: '/dir' });
    await list();
    expect(container.exec).toHaveBeenCalledTimes(7);
    state.listing = [opListing('c2', 'trainer')];
    const second = docker.getContainer('c2');
    second.exec
      .mockResolvedValueOnce(mockExec('ERR\0ENOENT\0'))
      .mockResolvedValue(mockExec(''));
    await expect(list()).rejects.toMatchObject({ status: 404 });
    expect((await list()).entries).toEqual([]);
    expect(second.exec).toHaveBeenCalledTimes(2);
  });
});

describe('streamed directories', () => {
  it('handles fragmented frame headers and payloads without counting header bytes as records', async () => {
    const { client, state, docker } = fakeDocker();
    state.listing = [opListing('c1', 'trainer')];
    const container = docker.getContainer('c1');
    const records = ['one', 'two', 'three'].map((name) =>
      frame(['F', 'f -', name, '', ''].join('\0')),
    );
    const chunks = [
      records[0].subarray(0, 5),
      records[0].subarray(5, 16),
      records[0].subarray(16),
      ...records.slice(1),
    ];
    container.exec.mockResolvedValueOnce({
      start: async () => Readable.from(chunks),
      inspect: async () => ({ Running: false, ExitCode: 0 }),
    });
    const files = createRuntimeFiles(client);
    const result = await files.list(JOB, { path: '/', limit: 1 });
    expect(result.entries.map((entry) => entry.name)).toEqual(['one']);
    expect(result.truncated).toBe(true);
  });

  it('lists a thousand entries arriving in separate frames', async () => {
    const { client, state, docker } = fakeDocker();
    state.listing = [opListing('c1', 'trainer')];
    const container = docker.getContainer('c1');
    const chunks = Array.from({ length: 1000 }, (_, i) =>
      frame(['G', '644 f - 10 1700000000', 'item-' + i, '', ''].join('\0')),
    );
    container.exec.mockResolvedValueOnce({
      start: async () => Readable.from(chunks),
      inspect: async () => ({ Running: false, ExitCode: 0 }),
    });
    const files = createRuntimeFiles(client);
    expect((await files.list(JOB, { path: '/work' })).entries).toHaveLength(
      1000,
    );
  });
});
