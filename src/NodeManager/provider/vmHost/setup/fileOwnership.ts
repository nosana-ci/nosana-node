import fs from 'node:fs';
import path from 'node:path';

/** Changes a file's owner without following a symlink (lchown). */
export type Chown = (file: string, uid: number, gid: number) => void;

/** Read-write for the owner and the group. */
const GROUP_READ_WRITE = 0o660;

/** Gives a device to the group, read-write, keeping its owner. Throws when it is missing. */
export function grantToGroup(device: string, gid: number, chown: Chown): void {
  if (!fs.existsSync(device)) throw new Error(`${device} is missing`);
  chown(device, fs.statSync(device).uid, gid);
  fs.chmodSync(device, GROUP_READ_WRITE);
}

/** Gives the owner everything under `dir`, `dir` too, never following a symlink. */
export function chownTree(dir: string, uid: number, gid: number, chown: Chown): void {
  chown(dir, uid, gid);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) chownTree(file, uid, gid, chown);
    else chown(file, uid, gid);
  }
}
