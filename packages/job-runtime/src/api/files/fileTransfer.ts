import fs from 'fs';
import path from 'path';
import type { Readable } from 'stream';
import { createGzip } from 'zlib';
import type { Container } from 'dockerode';

import { mapDockerArchiveError, resolveDownloadTarget } from './archiveStat.js';
import { numericOwner } from './containerMounts.js';
import { normalizeContainerPath } from './containerPath.js';
import {
  assertFileDestination,
  mutationPath,
  type MutationContext,
} from './mutationPath.js';
import { resolveInlineContentType } from './downloadHeaders.js';
import {
  createSingleFileTarStream,
  extractSingleFileFromTar,
  truncateReadableStream,
} from './tarStream.js';
import { spoolStreamToTempFile } from './tempSpool.js';
import {
  ContainerDownloadResult,
  ContainerFilesError,
  ContainerFilesUploadInput,
  DownloadDisposition,
} from './types.js';

/** Streams a regular file (raw, optional `maxBytes` preview) or directory (`.tar.gz`). */
export async function downloadContainerPath(
  container: Container,
  options: {
    path: string;
    disposition?: DownloadDisposition;
    maxBytes?: number;
  },
): Promise<ContainerDownloadResult> {
  const requestedPath = normalizeContainerPath(options.path, 'path');
  const target = await resolveDownloadTarget(container, requestedPath);

  let archiveStream: Readable;
  try {
    archiveStream = (await container.getArchive({
      path: target.path,
    })) as unknown as Readable;
  } catch (error) {
    throw mapDockerArchiveError(error, target.path);
  }

  const downloadName =
    path.posix.basename(requestedPath) ||
    path.posix.basename(target.path) ||
    'root';

  if (target.type === 'directory') {
    return createDirectoryDownload(archiveStream, downloadName);
  }
  return createFileDownload(archiveStream, {
    downloadName,
    fallbackSize: target.size,
    disposition: options.disposition ?? 'attachment',
    maxBytes: options.maxBytes,
  });
}

/**
 * Streams a single file upload into an existing container directory via
 * `putArchive` (follows symlinked parent directories). Note: Docker/Podman
 * `putArchive` extracts directly onto the target path and is not atomic.
 */
export async function uploadContainerFile(
  { container, mounts, user }: MutationContext,
  input: ContainerFilesUploadInput,
  maxBytes: number,
): Promise<{ path: string; bytesWritten: number }> {
  const targetPath = normalizeContainerPath(input.path, 'path');
  if (input.contentLength !== undefined && input.contentLength > maxBytes) {
    throw new ContainerFilesError(
      `Upload size exceeds limit of ${maxBytes} bytes`,
      413,
    );
  }

  const resolvedTarget = await mutationPath(
    container,
    mounts,
    targetPath,
    'upload to',
  );
  await assertFileDestination(container, resolvedTarget, input);

  const bytesWritten = await streamUploadToContainer(container, {
    parentDir: path.posix.dirname(resolvedTarget),
    fileName: path.posix.basename(resolvedTarget),
    content: input.content,
    contentLength: input.contentLength,
    maxBytes,
    owner: numericOwner(user),
  });
  return { path: targetPath, bytesWritten };
}

async function createFileDownload(
  archiveStream: Readable,
  params: {
    downloadName: string;
    fallbackSize: number;
    disposition: DownloadDisposition;
    maxBytes?: number;
  },
): Promise<ContainerDownloadResult> {
  const extracted = await extractSingleFileFromTar(archiveStream);
  const fullSize = extracted.size ?? params.fallbackSize;
  const contentType =
    params.disposition === 'inline'
      ? resolveInlineContentType(params.downloadName)
      : 'application/octet-stream';

  if (params.maxBytes !== undefined) {
    const truncated = fullSize > params.maxBytes;
    return {
      kind: 'file',
      filename: params.downloadName,
      contentType,
      disposition: params.disposition,
      size: truncated ? params.maxBytes : fullSize,
      totalSize: fullSize,
      truncated,
      stream: truncated
        ? truncateReadableStream(extracted.stream, params.maxBytes)
        : extracted.stream,
    };
  }

  return {
    kind: 'file',
    filename: params.downloadName,
    contentType,
    disposition: params.disposition,
    size: fullSize,
    stream: extracted.stream,
  };
}

function createDirectoryDownload(
  archiveStream: Readable,
  directoryName: string,
): ContainerDownloadResult {
  const gzip = createGzip();
  archiveStream.on('error', (err) => gzip.destroy(err));
  gzip.on('close', () => {
    if (!archiveStream.destroyed) archiveStream.destroy();
  });
  archiveStream.pipe(gzip);

  return {
    kind: 'directory',
    filename: `${directoryName}.tar.gz`,
    contentType: 'application/gzip',
    disposition: 'attachment',
    stream: gzip,
  };
}

async function streamUploadToContainer(
  container: Container,
  params: {
    parentDir: string;
    fileName: string;
    content: Readable;
    contentLength?: number;
    maxBytes: number;
    owner: { uid: number; gid: number };
  },
): Promise<number> {
  const { parentDir, fileName, content, contentLength, maxBytes, owner } =
    params;

  if (
    contentLength !== undefined &&
    Number.isInteger(contentLength) &&
    contentLength >= 0
  ) {
    const tarStream = createSingleFileTarStream({
      name: fileName,
      size: contentLength,
      content,
      maxBytes,
      uid: owner.uid,
      gid: owner.gid,
    });
    await putArchiveGuarded(container, tarStream, parentDir);
    return contentLength;
  }

  const spooled = await spoolStreamToTempFile(content, maxBytes);
  try {
    const tarStream = createSingleFileTarStream({
      name: fileName,
      size: spooled.size,
      content: fs.createReadStream(spooled.filePath),
      maxBytes,
      uid: owner.uid,
      gid: owner.gid,
    });
    await putArchiveGuarded(container, tarStream, parentDir);
    return spooled.size;
  } finally {
    await spooled.cleanup();
  }
}

async function putArchiveGuarded(
  container: Container,
  tarStream: Readable,
  parentDir: string,
): Promise<void> {
  try {
    await container.putArchive(tarStream, {
      path: parentDir,
      noOverwriteDirNonDir: 'true',
    });
  } catch (error) {
    throw mapDockerArchiveError(error, parentDir);
  }
}
