import { PassThrough, Readable } from 'stream';
import { describe, expect, it } from 'vitest';

import {
  createSingleFileTarStream,
  extractSingleFileFromTar,
  truncateReadableStream,
} from '../tarStream.js';
import { spoolStreamToTempFile } from '../tempSpool.js';

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('tarStream', () => {
  it('round-trips a regular file without buffering', async () => {
    const payload = Buffer.from('hello container file browser!\n\x00\xff', 'binary');
    const tarStream = createSingleFileTarStream({
      name: 'output.bin',
      size: payload.length,
      content: Readable.from([payload.subarray(0, 10), payload.subarray(10)]),
      maxBytes: 1024,
      uid: 1000,
      gid: 1000,
    });

    const extracted = await extractSingleFileFromTar(tarStream);
    expect(extracted.size).toBe(payload.length);
    expect(await collect(extracted.stream)).toEqual(payload);
  });

  it('round-trips an empty 0-byte file', async () => {
    const tarStream = createSingleFileTarStream({
      name: 'empty.txt',
      size: 0,
      content: Readable.from([]),
      maxBytes: 1024,
    });

    const extracted = await extractSingleFileFromTar(tarStream);
    expect(extracted.size).toBe(0);
    expect(await collect(extracted.stream)).toEqual(Buffer.alloc(0));
  });

  it('emits PAX extended headers for filenames longer than 100 bytes', async () => {
    const longName = `${'very-long-segment-'.repeat(7)}file.txt`;
    expect(Buffer.byteLength(longName)).toBeGreaterThan(100);
    const payload = Buffer.from('pax payload');

    const tarStream = createSingleFileTarStream({
      name: longName,
      size: payload.length,
      content: Readable.from([payload]),
      maxBytes: 1024,
    });

    const extracted = await extractSingleFileFromTar(tarStream);
    expect(await collect(extracted.stream)).toEqual(payload);
  });

  it('rejects oversized uploads and Content-Length mismatches', async () => {
    expect(() =>
      createSingleFileTarStream({
        name: 'big.bin',
        size: 2048,
        content: Readable.from([]),
        maxBytes: 1024,
      }),
    ).toThrow('exceeds limit');

    const tooShort = createSingleFileTarStream({
      name: 'short.bin',
      size: 10,
      content: Readable.from([Buffer.from('123')]),
      maxBytes: 1024,
    });
    await expect(collect(tooShort)).rejects.toThrow('ended before declared');

    const tooLong = createSingleFileTarStream({
      name: 'long.bin',
      size: 3,
      content: Readable.from([Buffer.from('12345')]),
      maxBytes: 1024,
    });
    await expect(collect(tooLong)).rejects.toThrow('exceeded declared');
  });

  it('truncates readable streams at maxBytes and destroys the upstream source', async () => {
    const source = Readable.from([
      Buffer.from('0123456789'),
      Buffer.from('abcdefghij'),
    ]);
    const truncated = truncateReadableStream(source, 13);
    expect((await collect(truncated)).toString('utf8')).toBe('0123456789abc');
    expect(source.destroyed).toBe(true);
  });

  it('propagates mid-stream tarSource errors onto the extracted output stream', async () => {
    const payload = Buffer.alloc(1024, 0x41);
    const fullTar = await collect(
      createSingleFileTarStream({
        name: 'big.bin',
        size: payload.length,
        content: Readable.from([payload]),
        maxBytes: 4096,
      }),
    );

    const upstream = new PassThrough();
    const extraction = extractSingleFileFromTar(upstream);
    // Feed tar header + partial body so the entry resolves, then fail mid-stream.
    upstream.write(fullTar.subarray(0, 600));
    const { stream } = await extraction;

    const readPromise = collect(stream);
    upstream.destroy(new Error('daemon socket reset'));
    await expect(readPromise).rejects.toThrow('Container archive stream failed');
  });

  it('rejects oversized or failing spool streams cleanly without unhandled errors', async () => {
    await expect(
      spoolStreamToTempFile(
        Readable.from([Buffer.alloc(100), Buffer.alloc(100)]),
        150,
      ),
    ).rejects.toMatchObject({ status: 413 });

    const failing = new PassThrough();
    const pending = spoolStreamToTempFile(failing, 1024);
    failing.destroy(new Error('client aborted'));
    await expect(pending).rejects.toMatchObject({ status: 502 });
  });
});
