import type { Readable } from 'stream';

export type ContainerFileType = 'file' | 'directory' | 'symlink' | 'other';

export type SymlinkTargetType = 'file' | 'directory' | 'other' | 'broken';

export type ContainerChangeKind = 'added' | 'modified' | 'deleted';

export interface ContainerFileEntry {
  name: string;
  path: string;
  type: ContainerFileType;
  size: number;
  /** Octal permission string (e.g. `'0644'`, `'0755'`). */
  mode: string;
  /** ISO 8601 UTC modification time, or `null` when unavailable. */
  mtime: string | null;
  symlinkTarget?: string;
  /** Kind of entry a symlink resolves to (`'directory'` lets UI open it as a folder). */
  symlinkTargetType?: SymlinkTargetType;
  /** Layer diff badge relative to the base image, when requested. */
  change?: ContainerChangeKind;
}

export interface ContainerFileStat {
  name: string;
  path: string;
  type: ContainerFileType;
  size: number;
  mode: string;
  mtime: string | null;
  symlinkTarget?: string;
}

export interface ContainerListResult {
  path: string;
  entries: ContainerFileEntry[];
  truncated: boolean;
}

export interface ContainerChangeEntry {
  path: string;
  kind: ContainerChangeKind;
}

export interface ContainerChangesResult {
  changes: ContainerChangeEntry[];
  truncated: boolean;
}

export interface ContainerMountView {
  destination: string;
  type: string;
  readonly: boolean;
}

export interface ContainerFilesInfo {
  workingDir: string;
  /** Configured container user (`Config.User`, or `'root'` when unset). */
  user: string;
  mounts: ContainerMountView[];
}

export type DownloadDisposition = 'attachment' | 'inline';

export interface ContainerDownloadResult {
  kind: 'file' | 'directory';
  filename: string;
  contentType: string;
  disposition: DownloadDisposition;
  size?: number;
  /** Full file size when `maxBytes` truncated the response stream. */
  totalSize?: number;
  truncated?: boolean;
  stream: Readable;
}

export interface ContainerDownloadToken {
  token: string;
  expiresAt: string;
}

export interface ContainerFilesUploadInput {
  op?: string;
  path: string;
  content: Readable;
  contentLength?: number;
  /** When `false` (default), returns `409` if the target file already exists. */
  overwrite?: boolean;
}

/**
 * Error with an HTTP status code so routes map domain and container-lookup
 * failures cleanly without duck-typing.
 */
export class ContainerFilesError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'ContainerFilesError';
  }
}

/** Container filesystem operations exposed behind `/files*` on the Job API. */
export interface ContainerFilesPort {
  invalidateListings(): void;

  info(
    jobId: string,
    options: { op?: string },
  ): Promise<ContainerFilesInfo>;

  list(
    jobId: string,
    options: {
      op?: string;
      path: string;
      limit?: number;
      includeChanges?: boolean;
      fresh?: boolean;
    },
  ): Promise<ContainerListResult>;

  stat(
    jobId: string,
    options: { op?: string; path: string },
  ): Promise<ContainerFileStat>;

  changes(
    jobId: string,
    options: { op?: string; fresh?: boolean; prefix?: string; limit?: number },
  ): Promise<ContainerChangesResult>;

  download(
    jobId: string,
    options: {
      op?: string;
      path: string;
      disposition?: DownloadDisposition;
      maxBytes?: number;
    },
  ): Promise<ContainerDownloadResult>;

  upload(
    jobId: string,
    input: ContainerFilesUploadInput,
  ): Promise<{ path: string; bytesWritten: number }>;

  mkdir(
    jobId: string,
    options: { op?: string; path: string; recursive?: boolean },
  ): Promise<{ path: string }>;

  remove(
    jobId: string,
    options: { op?: string; path: string; recursive?: boolean },
  ): Promise<{ path: string }>;

  move(
    jobId: string,
    options: { op?: string; from: string; to: string; overwrite?: boolean },
  ): Promise<{ from: string; to: string }>;
}
