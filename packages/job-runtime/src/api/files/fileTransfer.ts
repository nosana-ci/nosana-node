import fs from 'fs';
import path from 'path';
import type { Readable } from 'stream';
import { createGzip } from 'zlib';
import type { Container } from 'dockerode';

import {
  inspectContainerFilesInfo,
  mapDockerArchiveError,
  readContainerNumericOwner,
  resolveContainerTarget,
  statArchivePathOptional,
} from './archiveStat.js';
import type { ContainerChangesCache } from './containerChanges.js';
import {
  assertMutablePath,
  isSameOrAncestorPath,
  normalizeContainerPath,
} from './containerPath.js';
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
  const target = await resolveContainerTarget(container, requestedPath, {
    checkDownloadable: true,
  });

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
  resolveContainer: () => Promise<Container>,
  input: ContainerFilesUploadInput,
  maxBytes: number,
  changesCache: ContainerChangesCache,
): Promise<{ path: string; bytesWritten: number }> {
  const targetPath = normalizeContainerPath(input.path, 'path');
  assertMutablePath(targetPath, 'upload to');
  if (input.contentLength !== undefined && input.contentLength > maxBytes) {
    throw new ContainerFilesError(
      `Upload size exceeds limit of ${maxBytes} bytes`,
      413,
    );
  }

  const container = await resolveContainer();
  const parentDir = path.posix.dirname(targetPath);
  const fileName = path.posix.basename(targetPath);

  const resolvedParent = await resolveUploadParent(container, parentDir);
  const resolvedTarget = path.posix.join(resolvedParent, fileName);
  await assertWritableUploadTarget(
    container,
    targetPath,
    resolvedTarget,
    input.overwrite ?? false,
  );

  const owner = await readContainerNumericOwner(container);
  const bytesWritten = await streamUploadToContainer(container, {
    parentDir: resolvedParent,
    fileName,
    content: input.content,
    contentLength: input.contentLength,
    maxBytes,
    owner,
  });
  changesCache.invalidate(container.id);
  return { path: targetPath, bytesWritten };
}

async function resolveUploadParent(
  container: Container,
  parentDir: string,
): Promise<string> {
  const parentStat = await resolveContainerTarget(container, parentDir);
  if (parentStat.type !== 'directory') {
    throw new ContainerFilesError(
      `Parent path is not a directory: ${parentDir}`,
      400,
    );
  }
  return parentStat.path;
}

async function assertWritableUploadTarget(
  container: Container,
  requestedPath: string,
  resolvedTarget: string,
  overwrite: boolean,
): Promise<void> {
  const { mounts } = await inspectContainerFilesInfo(container).catch(() => ({
    mounts: [],
  }));
  const roMount = mounts.find(
    (mount) =>
      mount.readonly &&
      (isSameOrAncestorPath(mount.destination, requestedPath) ||
        isSameOrAncestorPath(mount.destination, resolvedTarget)),
  );
  if (roMount) {
    throw new ContainerFilesError(
      `Cannot upload into read-only mount '${roMount.destination}'`,
      403,
    );
  }

  const existing = await statArchivePathOptional(container, resolvedTarget);
  if (!existing) return;
  if (existing.type === 'directory') {
    throw new ContainerFilesError(
      `Cannot overwrite directory '${requestedPath}' with a file`,
      409,
    );
  }
  if (!overwrite) {
    throw new ContainerFilesError(
      `File already exists: ${requestedPath} (pass overwrite=true to replace)`,
      409,
    );
  }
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
