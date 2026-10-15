/**
 * Minimal POSIX ustar archives for the runtime's archive endpoints, which is
 * how a file is written into, or read out of, a container without a tar
 * dependency. `createTar` is a COPY of src/NodeManager/provider/sshSidecar.ts
 * (the package never imports from the node); `readTarFile` is its reader.
 */

const BLOCK = 512;

/** Builds an in-memory ustar archive of small regular files. */
export function createTar(
  files: Array<{ name: string; content: Buffer; mode: number }>,
): Buffer {
  // Two zero-filled 512-byte blocks mark the end of the archive.
  const trailer = Buffer.alloc(1024, 0);
  return Buffer.concat([...files.map(tarEntry), trailer]);
}

function tarEntry({
  name,
  content,
  mode,
}: {
  name: string;
  content: Buffer;
  mode: number;
}): Buffer {
  const header = Buffer.alloc(512, 0);

  const writeOctal = (value: number, offset: number, length: number) => {
    // length includes the trailing NUL terminator.
    const str = value.toString(8).padStart(length - 1, '0');
    header.write(`${str}\0`, offset, length, 'ascii');
  };

  header.write(name, 0, 100, 'utf8'); // name
  writeOctal(mode & 0o7777, 100, 8); // mode
  writeOctal(0, 108, 8); // uid
  writeOctal(0, 116, 8); // gid
  writeOctal(content.length, 124, 12); // size
  writeOctal(Math.floor(Date.now() / 1000), 136, 12); // mtime
  header.write('        ', 148, 8, 'ascii'); // checksum placeholder (8 spaces)
  header.write('0', 156, 1, 'ascii'); // typeflag: normal file
  header.write('ustar', 257, 5, 'ascii'); // magic
  header.write('00', 263, 2, 'ascii'); // version

  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  // 6 octal digits, NUL, space.
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

  const paddedContentLength = Math.ceil(content.length / 512) * 512;
  const body = Buffer.alloc(paddedContentLength, 0);
  content.copy(body);

  return Buffer.concat([header, body]);
}

function field(header: Buffer, offset: number, length: number): string {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? length : end).toString('utf8');
}

/**
 * The content of the regular file called `name` (its base name) in a ustar
 * archive, or `undefined` when there is none. Other entries (directories,
 * PAX headers) are skipped.
 */
export function readTarFile(archive: Buffer, name: string): Buffer | undefined {
  let offset = 0;
  while (offset + BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) return undefined;

    const size = parseInt(field(header, 124, 12).trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0) return undefined;
    const type = header[156];
    const entry = field(header, 0, 100);
    const body = offset + BLOCK;

    // '0' or NUL: a regular file.
    if (
      (type === 0x30 || type === 0) &&
      entry.split('/').filter(Boolean).pop() === name
    ) {
      return archive.subarray(body, body + size);
    }
    offset = body + Math.ceil(size / BLOCK) * BLOCK;
  }
  return undefined;
}
