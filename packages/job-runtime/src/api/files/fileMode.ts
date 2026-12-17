import type { ContainerChangeKind, ContainerFileType } from './types.js';

/** Go `io/fs.FileMode` bit masks returned in `X-Docker-Container-Path-Stat`. */
const GO_MODE_DIR = 0x80000000;
const GO_MODE_SYMLINK = 0x08000000;
const GO_MODE_DEVICE = 0x04000000;
const GO_MODE_NAMED_PIPE = 0x02000000;
const GO_MODE_SOCKET = 0x01000000;
const GO_MODE_SETUID = 0x00800000;
const GO_MODE_SETGID = 0x00400000;
const GO_MODE_CHAR_DEVICE = 0x00200000;
const GO_MODE_STICKY = 0x00100000;
const GO_MODE_IRREGULAR = 0x00080000;

/** POSIX `st_mode` file-type masks returned by `stat -c '%f'`. */
const POSIX_IFMT = 0o170000;
const POSIX_IFDIR = 0o040000;
const POSIX_IFREG = 0o100000;
const POSIX_IFLNK = 0o120000;

/**
 * Decodes Go's `io/fs.FileMode` bitmask from Docker's
 * `X-Docker-Container-Path-Stat` header.
 */
export function parseGoFileMode(rawMode: number): {
  type: ContainerFileType;
  mode: string;
  isSpecial: boolean;
} {
  const unsigned = rawMode >>> 0;
  let type: ContainerFileType = 'file';
  let isSpecial = false;

  if ((unsigned & GO_MODE_DIR) !== 0) {
    type = 'directory';
  } else if ((unsigned & GO_MODE_SYMLINK) !== 0) {
    type = 'symlink';
  } else if (
    (unsigned &
      (GO_MODE_DEVICE |
        GO_MODE_NAMED_PIPE |
        GO_MODE_SOCKET |
        GO_MODE_CHAR_DEVICE |
        GO_MODE_IRREGULAR)) !==
    0
  ) {
    type = 'other';
    isSpecial = true;
  }

  let permBits = unsigned & 0o777;
  if ((unsigned & GO_MODE_SETUID) !== 0) permBits |= 0o4000;
  if ((unsigned & GO_MODE_SETGID) !== 0) permBits |= 0o2000;
  if ((unsigned & GO_MODE_STICKY) !== 0) permBits |= 0o1000;

  return {
    type,
    mode: permBits.toString(8).padStart(4, '0'),
    isSpecial,
  };
}

/** Decodes raw POSIX `st_mode` (from `stat -c '%f'`). */
export function parsePosixMode(rawMode: number): {
  type: ContainerFileType;
  mode: string;
} {
  const kindBits = rawMode & POSIX_IFMT;
  let type: ContainerFileType = 'other';
  if (kindBits === POSIX_IFDIR) type = 'directory';
  else if (kindBits === POSIX_IFREG) type = 'file';
  else if (kindBits === POSIX_IFLNK) type = 'symlink';

  return {
    type,
    mode: (rawMode & 0o7777).toString(8).padStart(4, '0'),
  };
}

/** Maps Docker/Podman `/containers/{id}/changes` `Kind` integers to names. */
export function mapDockerChangeKind(kind: number): ContainerChangeKind | null {
  if (kind === 0) return 'modified';
  if (kind === 1) return 'added';
  if (kind === 2) return 'deleted';
  return null;
}
