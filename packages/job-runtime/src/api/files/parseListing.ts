import path from 'path';

import { parsePosixMode } from './fileMode.js';
import {
  ContainerFileEntry,
  ContainerFilesError,
  ContainerFileType,
  ContainerListResult,
  SymlinkTargetType,
} from './types.js';

/** Number of NUL-terminated fields per entry record emitted by the listing script. */
export const LIST_RECORD_NUL_FIELDS = 4;

/**
 * POSIX `/bin/sh` script that lists a single directory with NUL-delimited
 * 4-field records (`tag\0meta\0name\0link\0`) so filenames containing spaces,
 * quotes, tabs, or newlines parse losslessly. Uses GNU `find -printf` (single
 * process, ~6 ms for 1k files) when available and falls back to a portable
 * POSIX `stat`/test loop for BusyBox/Alpine images.
 */
export const LIST_DIRECTORY_SCRIPT = [
  'dir="$1"',
  'limit="$2"',
  'if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then printf "ERR\\0ENOENT\\0"; exit 0; fi',
  'if [ ! -d "$dir" ]; then printf "ERR\\0ENOTDIR\\0"; exit 0; fi',
  'if ! cd "$dir" 2>/dev/null; then printf "ERR\\0EACCES\\0"; exit 0; fi',
  'if find . -maxdepth 0 -printf "" >/dev/null 2>&1; then',
  '  find . -maxdepth 1 -mindepth 1 -printf "G\\0%m %y %Y %s %T@\\0%f\\0%l\\0" 2>/dev/null || true',
  '  exit 0',
  'fi',
  'has_stat=0',
  'if stat -c "%f %s %Y" . >/dev/null 2>&1; then has_stat=1; fi',
  'count=0',
  'for name in .* *; do',
  '  case "$name" in .|..) continue ;; esac',
  '  if [ ! -e "./$name" ] && [ ! -L "./$name" ]; then continue; fi',
  '  count=$((count + 1))',
  '  if [ "$count" -gt "$limit" ]; then printf "TRUNC\\0"; break; fi',
  '  link=""',
  '  lkind="-"',
  '  if [ -L "./$name" ]; then',
  '    link=$(readlink "./$name" 2>/dev/null || true)',
  '    if [ -d "./$name" ]; then lkind="d"',
  '    elif [ -f "./$name" ]; then lkind="f"',
  '    elif [ ! -e "./$name" ]; then lkind="N"',
  '    else lkind="o"',
  '    fi',
  '  fi',
  '  if [ "$has_stat" -eq 1 ]; then',
  '    meta=$(stat -c "%f %s %Y" "./$name" 2>/dev/null || true)',
  '    [ -n "$meta" ] || continue',
  '    printf "E\\0%s %s\\0%s\\0%s\\0" "$meta" "$lkind" "$name" "$link"',
  '  else',
  '    kind="o"',
  '    if [ -L "./$name" ]; then kind="l"',
  '    elif [ -d "./$name" ]; then kind="d"',
  '    elif [ -f "./$name" ]; then kind="f"',
  '    fi',
  '    printf "F\\0%s %s\\0%s\\0%s\\0" "$kind" "$lkind" "$name" "$link"',
  '  fi',
  'done',
].join('\n');

const SHORT_TYPES: Record<string, ContainerFileType> = {
  d: 'directory',
  f: 'file',
  l: 'symlink',
  o: 'other',
};

/** Parses the NUL-delimited stdout emitted by {@link LIST_DIRECTORY_SCRIPT}. */
export function parseDirectoryListing(
  stdout: Buffer,
  dirPath: string,
  limit?: number,
  stoppedEarly = false,
): ContainerListResult {
  const fields = splitNulFields(stdout);
  const entries: ContainerFileEntry[] = [];
  let truncated = stoppedEarly;
  let index = 0;

  while (index < fields.length) {
    const tag = fields[index++];
    if (tag === 'ERR') throwListingError(fields[index] ?? 'UNKNOWN', dirPath);
    if (tag === 'TRUNC') {
      truncated = true;
      break;
    }
    if (index + 2 >= fields.length) break;
    const entry = parseEntryRecord(
      tag,
      fields[index],
      fields[index + 1],
      fields[index + 2],
      dirPath,
    );
    index += 3;
    if (entry) entries.push(entry);
  }

  entries.sort(compareEntries);
  if (limit !== undefined && entries.length > limit) {
    return { path: dirPath, entries: entries.slice(0, limit), truncated: true };
  }
  return { path: dirPath, entries, truncated };
}

function parseEntryRecord(
  tag: string,
  meta: string,
  name: string,
  link: string,
  dirPath: string,
): ContainerFileEntry | undefined {
  if (tag === 'G') return parseGnuFindRecord(meta, name, link, dirPath);
  if (tag === 'E') return parseStatRecord(meta, name, link, dirPath);
  if (tag === 'F') return parseFallbackRecord(meta, name, link, dirPath);
  return undefined;
}

function parseGnuFindRecord(
  meta: string,
  name: string,
  link: string,
  dirPath: string,
): ContainerFileEntry | undefined {
  if (!name) return undefined;
  const [octalMode = '0', kind = 'o', resolvedKind = '-', sizeStr = '0', mtimeStr = ''] =
    meta.trim().split(/\s+/);
  const type = SHORT_TYPES[kind] ?? 'other';
  return attachSymlinkFields(
    {
      name,
      path: joinEntryPath(dirPath, name),
      type,
      size: parseNonNegativeInt(sizeStr),
      mode: octalMode.padStart(4, '0'),
      mtime: parseEpochSeconds(mtimeStr),
    },
    link,
    resolvedKind,
  );
}

function parseStatRecord(
  meta: string,
  name: string,
  link: string,
  dirPath: string,
): ContainerFileEntry | undefined {
  const [hexMode = '', sizeStr = '', mtimeStr = '', resolvedKind = '-'] = meta
    .trim()
    .split(/\s+/);
  const rawMode = Number.parseInt(hexMode, 16);
  if (!Number.isFinite(rawMode) || !name) return undefined;

  const { type, mode } = parsePosixMode(rawMode);
  return attachSymlinkFields(
    {
      name,
      path: joinEntryPath(dirPath, name),
      type,
      size: parseNonNegativeInt(sizeStr),
      mode,
      mtime: parseEpochSeconds(mtimeStr),
    },
    link,
    resolvedKind,
  );
}

function parseFallbackRecord(
  meta: string,
  name: string,
  link: string,
  dirPath: string,
): ContainerFileEntry {
  const [kind = 'o', resolvedKind = '-'] = meta.trim().split(/\s+/);
  const type = SHORT_TYPES[kind] ?? 'other';
  return attachSymlinkFields(
    {
      name,
      path: joinEntryPath(dirPath, name),
      type,
      size: 0,
      mode: '0000',
      mtime: null,
    },
    link,
    resolvedKind,
  );
}

function attachSymlinkFields(
  entry: ContainerFileEntry,
  link: string,
  resolvedKind: string,
): ContainerFileEntry {
  if (entry.type !== 'symlink') return entry;
  if (link) entry.symlinkTarget = link;
  const targetType = mapSymlinkTargetType(resolvedKind);
  if (targetType) entry.symlinkTargetType = targetType;
  return entry;
}

function mapSymlinkTargetType(code: string): SymlinkTargetType | undefined {
  if (code === 'd') return 'directory';
  if (code === 'f') return 'file';
  if (code === 'N' || code === 'L') return 'broken';
  if (code === '-' || code === '' || code === '?') return undefined;
  return 'other';
}

function splitNulFields(buffer: Buffer): string[] {
  if (buffer.length === 0) return [];
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] === 0) {
      fields.push(buffer.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  return fields;
}

function parseNonNegativeInt(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parseEpochSeconds(raw: string): string | null {
  const seconds = Number.parseFloat(raw);
  return Number.isFinite(seconds)
    ? new Date(Math.floor(seconds * 1000)).toISOString()
    : null;
}

function joinEntryPath(dirPath: string, name: string): string {
  return dirPath === '/' ? `/${name}` : path.posix.join(dirPath, name);
}

function throwListingError(code: string, dirPath: string): never {
  if (code === 'ENOENT') {
    throw new ContainerFilesError(`Path not found: ${dirPath}`, 404);
  }
  if (code === 'ENOTDIR') {
    throw new ContainerFilesError(`Not a directory: ${dirPath}`, 400);
  }
  if (code === 'EACCES') {
    throw new ContainerFilesError(`Permission denied: ${dirPath}`, 403);
  }
  throw new ContainerFilesError(
    `Could not list directory '${dirPath}': ${code}`,
    502,
  );
}

/** Directories first, then case-insensitive alphabetical order by name. */
function compareEntries(a: ContainerFileEntry, b: ContainerFileEntry): number {
  const aIsDir = a.type === 'directory' ? 0 : 1;
  const bIsDir = b.type === 'directory' ? 0 : 1;
  if (aIsDir !== bIsDir) return aIsDir - bIsDir;
  return a.name.localeCompare(b.name);
}
