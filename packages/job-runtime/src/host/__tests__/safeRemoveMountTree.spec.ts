import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { findMountsUnder, safeRemoveMountTree } from '../safeRemoveMountTree.js';

describe('safeRemoveMountTree', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('finds active mounts under targetDir deepest-first and decodes octal escapes', () => {
    const mountInfo = [
      '10 1 0:5 / / rw,relatime - ext4 /dev/sda1 rw',
      '42 10 0:99 / /tmp/job-1/rclone/abc/mnt/data rw - fuse.rclone remote:b rw',
      '43 42 0:100 / /tmp/job-1/rclone/abc/mnt/data/sub\\040dir rw - fuse.rclone remote:b2 rw',
      '44 10 0:101 / /tmp/job-10/rclone/xyz/mnt/data rw - fuse.rclone remote:other rw',
    ].join('\n');

    expect(findMountsUnder(mountInfo, '/tmp/job-1')).toEqual([
      '/tmp/job-1/rclone/abc/mnt/data/sub dir',
      '/tmp/job-1/rclone/abc/mnt/data',
    ]);
  });

  it('refuses to recursively delete targetDir if an active FUSE mount remains', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-fuse-guard-'));
    dirs.push(dir);
    const dataDir = path.join(dir, 'rclone', 'abc', 'mnt', 'data');
    await fs.mkdir(dataDir, { recursive: true });
    const sentinel = path.join(dataDir, 'bucket-object.txt');
    await fs.writeFile(sentinel, 'do-not-delete');

    const mountLine = `42 10 0:99 / ${dataDir} rw - fuse.rclone remote:bucket rw`;
    const result = await safeRemoveMountTree(dir, {
      allowLazyUnmount: false,
      readMountInfo: async () => mountLine,
    });

    expect(result).toEqual({ removed: false, remainingMounts: [dataDir] });
    expect(await fs.readFile(sentinel, 'utf8')).toBe('do-not-delete');
  });

  it('lazy-unmounts stale mounts when allowed and deletes targetDir once unmounted', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nosana-fuse-unmount-'));
    dirs.push(dir);
    const dataDir = path.join(dir, 'rclone', 'abc', 'mnt', 'data');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dir, 'marker.txt'), 'ok');

    let mounted = true;
    const unmountPath = vi.fn(async () => {
      mounted = false;
    });

    const result = await safeRemoveMountTree(dir, {
      allowLazyUnmount: true,
      readMountInfo: async () =>
        mounted ? `42 10 0:99 / ${dataDir} rw - fuse.rclone remote:bucket rw` : '',
      unmountPath,
    });

    expect(unmountPath).toHaveBeenCalledWith(dataDir);
    expect(result).toEqual({ removed: true, remainingMounts: [] });
    await expect(fs.stat(dir)).rejects.toThrow();
  });
});
