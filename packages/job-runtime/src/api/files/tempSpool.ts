import fs from 'fs';
import os from 'os';
import path from 'path';
import { Transform, type Readable } from 'stream';
import { pipeline } from 'stream/promises';

import { ContainerFilesError } from './types.js';

/**
 * Spools an unknown-length upload stream to a temporary file using
 * `stream.pipeline` so write errors (ENOSPC/EIO) never become unhandled
 * `'error'` events and never leak drain listeners.
 */
export async function spoolStreamToTempFile(
  stream: Readable,
  maxBytes: number,
): Promise<{ filePath: string; size: number; cleanup: () => Promise<void> }> {
  // Capture errors emitted before `pipeline()` attaches (e.g. while creating tempDir).
  let earlyError: Error | undefined;
  const onEarlyError = (err: Error) => {
    earlyError = err;
  };
  stream.once('error', onEarlyError);

  const tempDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'nosana-file-upload-'),
  );
  const filePath = path.join(tempDir, 'payload');
  const cleanup = async () => {
    await fs.promises
      .rm(tempDir, { recursive: true, force: true })
      .catch(() => undefined);
  };

  stream.off('error', onEarlyError);
  if (earlyError) {
    await cleanup();
    console.error(`Container file upload spool failed: ${earlyError.message}`);
    throw new ContainerFilesError('Could not buffer upload on the node', 502);
  }

  let size = 0;
  const byteLimiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) {
        callback(
          new ContainerFilesError(
            `Upload size exceeds limit of ${maxBytes} bytes`,
            413,
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });

  const writer = fs.createWriteStream(filePath, { mode: 0o600 });
  try {
    await pipeline(stream, byteLimiter, writer);
    return { filePath, size, cleanup };
  } catch (error) {
    await cleanup();
    if (error instanceof ContainerFilesError) throw error;
    console.error(
      `Container file upload spool failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new ContainerFilesError('Could not buffer upload on the node', 502);
  }
}
