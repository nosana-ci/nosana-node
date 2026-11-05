import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { assertNotTmpfs, makeVmWorkRoot } from '../workRoot.js';
import { useTmpDirs } from './fixtures.js';

const tmpDir = useTmpDirs();

const MOUNTS = [
  'overlay / overlay rw,relatime 0 0',
  'tmpfs /scratch tmpfs rw,nosuid,nodev 0 0',
  '/dev/md1 /mnt/md1 ext4 rw,relatime 0 0',
  'tmpfs /mnt/md1/scratch tmpfs rw 0 0',
  '/dev/sdb1 /mnt/with\\040space xfs rw 0 0',
].join('\n');

/** A mount table file with the given contents. */
function mountTable(contents: string): string {
  const file = path.join(tmpDir('nos-vmhost-'), 'mounts');
  fs.writeFileSync(file, contents);
  return file;
}

describe('assertNotTmpfs', () => {
  it('refuses a work root on a tmpfs, by the longest mount point holding it', () => {
    const table = mountTable(MOUNTS);
    expect(() => assertNotTmpfs('/scratch', table, 'linux')).toThrow(/is on a tmpfs \(\/scratch\)/);
    expect(() => assertNotTmpfs('/scratch/nosana/vms', table, 'linux')).toThrow(
      /data directory \(--config\) on disk/,
    );
    expect(() => assertNotTmpfs('/mnt/md1/scratch/vms', table, 'linux')).toThrow(/tmpfs/);
  });

  it('accepts a work root on disk', () => {
    const table = mountTable(MOUNTS);
    expect(() => assertNotTmpfs('/mnt/md1/vms', table, 'linux')).not.toThrow();
    expect(() => assertNotTmpfs('/scratchfoo', table, 'linux')).not.toThrow();
    expect(() => assertNotTmpfs('/var/lib/nosana', table, 'linux')).not.toThrow();
    expect(() => assertNotTmpfs('/mnt/with space/vms', table, 'linux')).not.toThrow();
  });

  it('takes the last mount of a mount point (an over-mount)', () => {
    const table = mountTable(`${MOUNTS}\n/dev/sdc1 /scratch ext4 rw 0 0`);
    expect(() => assertNotTmpfs('/scratch/vms', table, 'linux')).not.toThrow();
  });

  it('checks nothing off Linux or without a mount table', () => {
    const table = mountTable(MOUNTS);
    expect(() => assertNotTmpfs('/scratch', table, 'darwin')).not.toThrow();
    expect(() => assertNotTmpfs('/scratch', '/nonexistent/mounts', 'linux')).not.toThrow();
  });
});

describe('makeVmWorkRoot', () => {
  it('makes the work root `vms` under the node’s data directory', () => {
    const dataDir = tmpDir('nos-data-');
    const workRoot = makeVmWorkRoot(dataDir, mountTable('/dev/md1 / ext4 rw 0 0'), 'linux');
    expect(workRoot).toBe(path.join(dataDir, 'vms'));
    expect(fs.statSync(workRoot).isDirectory()).toBe(true);
  });

  it('refuses a data directory on a tmpfs, naming --config', () => {
    const dataDir = tmpDir('nos-data-');
    const table = mountTable(`/dev/md1 / ext4 rw 0 0\ntmpfs ${dataDir} tmpfs rw 0 0`);
    expect(() => makeVmWorkRoot(dataDir, table, 'linux')).toThrow(
      `VM work root ${path.join(dataDir, 'vms')} is on a tmpfs`,
    );
    expect(() => makeVmWorkRoot(dataDir, table, 'linux')).toThrow(/--config/);
  });
});
