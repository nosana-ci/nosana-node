import { execFileSync } from 'node:child_process';

/** A host user, as the passwd and group databases know them. */
export interface HostUser {
  name: string;
  uid: number;
  gid: number;
  home: string;
  /** The names of the groups the user is in. */
  groups: string[];
}

/** The user of that name; throws when there is none. */
export function lookupUser(name: string): HostUser {
  const [, , uid, gid, , home] = getent('passwd', name, `no user ${name} on this host`).split(':');
  const groups = execFileSync('id', ['-Gn', name], { encoding: 'utf8' }).trim().split(/\s+/);
  return { name, uid: Number(uid), gid: Number(gid), home, groups };
}

/** The id of the group of that name; throws when there is none. */
export function lookupGroupId(name: string): number {
  const [, , gid] = getent('group', name, `no ${name} group on this host: install QEMU/KVM`).split(
    ':',
  );
  return Number(gid);
}

/** A path with a leading `~` read as the user's home, as their shell would. */
export function expandHome(file: string, user: HostUser): string {
  return file.replace(/^~(?=$|\/)/, user.home);
}

/** One entry of a host database; throws `missing` when there is none. */
function getent(database: string, key: string, missing: string): string {
  try {
    return execFileSync('getent', [database, key], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error(missing);
  }
}
