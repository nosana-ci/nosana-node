import { PassThrough, Readable } from 'stream';
import * as tar from 'tar';

import { ContainerFilesError } from './types.js';

const TAR_BLOCK_SIZE = 512;
const TAR_EOF_TRAILER = Buffer.alloc(TAR_BLOCK_SIZE * 2, 0);
const MAX_USTAR_NAME_BYTES = 100;
const MAX_USTAR_OCTAL_SIZE = 0o77777777777;
const DEFAULT_FILE_MODE = 0o644;

export interface SingleFileTarOptions {
  name: string;
  size: number;
  content: Readable;
  maxBytes: number;
  mode?: number;
  uid?: number;
  gid?: number;
}

/**
 * Wraps a single file stream into a POSIX tar stream without buffering the
 * file in memory. Emits a PAX extended header automatically when the filename
 * exceeds 100 UTF-8 bytes or the file size exceeds the 8 GiB ustar limit.
 */
export function createSingleFileTarStream(
  options: SingleFileTarOptions,
): Readable {
  if (!Number.isInteger(options.size) || options.size < 0) {
    throw new ContainerFilesError('Invalid upload size', 400);
  }
  if (options.size > options.maxBytes) {
    throw new ContainerFilesError(
      `Upload size exceeds limit of ${options.maxBytes} bytes`,
      413,
    );
  }
  return Readable.from(generateSingleFileTar(options));
}

async function* generateSingleFileTar(
  options: SingleFileTarOptions,
): AsyncGenerator<Buffer> {
  const { name, size, content, maxBytes } = options;
  const needsPax =
    Buffer.byteLength(name, 'utf8') > MAX_USTAR_NAME_BYTES ||
    size > MAX_USTAR_OCTAL_SIZE;

  if (needsPax) {
    yield buildPaxBlocks(name, size);
  }
  yield buildUstarHeader({
    name: needsPax ? truncateAsciiName(name) : name,
    size: size > MAX_USTAR_OCTAL_SIZE ? 0 : size,
    mode: options.mode ?? DEFAULT_FILE_MODE,
    uid: options.uid ?? 0,
    gid: options.gid ?? 0,
    typeflag: '0',
  });

  yield* streamBoundedFileBody(content, size, maxBytes);

  const remainder = size % TAR_BLOCK_SIZE;
  if (remainder !== 0) {
    yield Buffer.alloc(TAR_BLOCK_SIZE - remainder, 0);
  }
  yield TAR_EOF_TRAILER;
}

async function* streamBoundedFileBody(
  content: Readable,
  expectedSize: number,
  maxBytes: number,
): AsyncGenerator<Buffer> {
  let written = 0;
  for await (const rawChunk of content) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    written += chunk.length;
    if (written > maxBytes) {
      throw new ContainerFilesError(
        `Upload size exceeds limit of ${maxBytes} bytes`,
        413,
      );
    }
    if (written > expectedSize) {
      throw new ContainerFilesError(
        'Upload body exceeded declared Content-Length',
        400,
      );
    }
    yield chunk;
  }
  if (written !== expectedSize) {
    throw new ContainerFilesError(
      'Upload body ended before declared Content-Length',
      400,
    );
  }
}

/**
 * Unwraps the first regular file entry from a `container.getArchive()` tar
 * stream as a streaming `Readable` without buffering the file in memory.
 */
export function extractSingleFileFromTar(
  tarStream: Readable,
): Promise<{ stream: Readable; size?: number }> {
  return new Promise((resolve, reject) => {
    const parser = new tar.Parse();
    let output: PassThrough | undefined;
    let settled = false;

    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        tarStream.destroy();
        reject(error);
        return;
      }
      if (output && !output.destroyed) {
        output.destroy(error);
      }
    };

    parser.on('entry', (entry) => {
      if (output || !isRegularTarEntry(entry.type)) {
        entry.resume();
        return;
      }
      settled = true;
      const piped = pipeTarEntry(entry, tarStream);
      output = piped.stream;
      resolve(piped);
    });
    parser.on('end', () => {
      if (!output) {
        fail(
          new ContainerFilesError(
            'Archive did not contain a regular file entry',
            404,
          ),
        );
      }
    });
    (parser as NodeJS.ReadWriteStream).on('error', (err: Error) => {
      console.error(`Container archive parse failed: ${err.message}`);
      fail(new ContainerFilesError('Failed to read container archive', 502));
    });
    tarStream.on('error', (err) => {
      console.error(`Container archive stream failed: ${err.message}`);
      fail(new ContainerFilesError('Container archive stream failed', 502));
    });
    tarStream.pipe(parser);
  });
}

function isRegularTarEntry(entryType: string | undefined): boolean {
  return (
    entryType === 'File' ||
    entryType === 'OldFile' ||
    entryType === 'ContiguousFile'
  );
}

function pipeTarEntry(
  entry: tar.ReadEntry,
  tarStream: Readable,
): { stream: PassThrough; size?: number } {
  const output = new PassThrough();
  output.on('close', () => {
    if (!tarStream.destroyed) tarStream.destroy();
  });
  entry.on('error', (err) => output.destroy(err));
  entry.pipe(output);
  return {
    stream: output,
    size: typeof entry.size === 'number' ? entry.size : undefined,
  };
}

/**
 * Streams at most `maxBytes` from `source`, then ends cleanly and destroys the
 * upstream stream so previewing a huge file does not transfer the rest of it.
 */
export function truncateReadableStream(
  source: Readable,
  maxBytes: number,
): Readable {
  const output = new PassThrough();
  let remaining = maxBytes;

  output.on('close', () => {
    if (!source.destroyed) source.destroy();
  });
  source.on('error', (err) => output.destroy(err));
  source.on('end', () => {
    if (!output.writableEnded) output.end();
  });

  if (remaining <= 0) {
    source.destroy();
    output.end();
    return output;
  }

  source.on('data', (rawChunk: Buffer | string) => {
    if (remaining <= 0) return;
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (chunk.length <= remaining) {
      remaining -= chunk.length;
      if (!output.write(chunk)) {
        source.pause();
        output.once('drain', () => source.resume());
      }
      return;
    }
    output.end(chunk.subarray(0, remaining));
    remaining = 0;
    source.destroy();
  });

  return output;
}

function buildPaxBlocks(name: string, size: number): Buffer {
  const records = [formatPaxRecord('path', name)];
  if (size > MAX_USTAR_OCTAL_SIZE) {
    records.push(formatPaxRecord('size', String(size)));
  }
  const payload = Buffer.concat(records);
  const header = buildUstarHeader({
    name: `PaxHeaders.0/${truncateAsciiName(name).slice(0, 80)}`,
    size: payload.length,
    mode: 0o644,
    uid: 0,
    gid: 0,
    typeflag: 'x',
  });
  const paddingLen =
    (TAR_BLOCK_SIZE - (payload.length % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
  return paddingLen > 0
    ? Buffer.concat([header, payload, Buffer.alloc(paddingLen, 0)])
    : Buffer.concat([header, payload]);
}

/** Formats one POSIX PAX record: `<totalByteLen> <key>=<value>\n`. */
function formatPaxRecord(key: string, value: string): Buffer {
  const suffix = ` ${key}=${value}\n`;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  let length = suffixBytes + String(suffixBytes).length;
  while (String(length).length + suffixBytes !== length) {
    length = String(length).length + suffixBytes;
  }
  return Buffer.from(`${length}${suffix}`, 'utf8');
}

function truncateAsciiName(name: string): string {
  const buf = Buffer.from(name, 'utf8');
  return buf.subarray(0, MAX_USTAR_NAME_BYTES).toString('utf8');
}

function buildUstarHeader(fields: {
  name: string;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  typeflag: '0' | 'x';
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  const writeOctal = (value: number, offset: number, length: number) => {
    const str = value.toString(8).padStart(length - 1, '0');
    header.write(`${str}\0`, offset, length, 'ascii');
  };

  header.write(fields.name, 0, MAX_USTAR_NAME_BYTES, 'utf8');
  writeOctal(fields.mode & 0o7777, 100, 8);
  writeOctal(fields.uid, 108, 8);
  writeOctal(fields.gid, 116, 8);
  writeOctal(fields.size, 124, 12);
  writeOctal(Math.floor(Date.now() / 1000), 136, 12);
  header.write('        ', 148, 8, 'ascii');
  header.write(fields.typeflag, 156, 1, 'ascii');
  header.write('ustar', 257, 5, 'ascii');
  header.write('00', 263, 2, 'ascii');

  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) checksum += header[i];
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

  return header;
}
