import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sweepVmImageCache } from '../sweepVmImageCache.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const cacheDirs: string[] = [];
function tmpCacheDir(name: string): string {
  const dir = path.join(os.tmpdir(), `nos-vmimg-${name}-${process.pid}`);
  cacheDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of cacheDirs) await fs.rm(dir, { recursive: true, force: true });
  cacheDirs.length = 0;
});

describe('sweepVmImageCache', () => {
  const OLD = 'https://r2.example.com/golden-vm/v1/golden-vm.qcow2';
  const NEW = 'https://r2.example.com/golden-vm/v2/golden-vm.qcow2';
  const dirOf = (url: string) => url.replace(/[^a-zA-Z0-9._-]/g, '_');

  /** A cache with the old and new images, and an empty work root. */
  async function setup(name: string) {
    const root = tmpCacheDir(`sweep-${name}`);
    const cacheDir = path.join(root, 'cache');
    const workRoot = path.join(root, 'work');
    await fs.mkdir(workRoot, { recursive: true });
    const image = async (url: string) => {
      const dir = path.join(cacheDir, dirOf(url));
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, 'golden-vm.qcow2');
      await fs.writeFile(file, 'disk-bytes');
      await fs.writeFile(`${file}.sha256`, sha256('disk-bytes'));
      return file;
    };
    const oldImage = await image(OLD);
    const newImage = await image(NEW);
    /** Backing files `qemu-img info` reports, per overlay. */
    const backing = new Map<string, string>();
    const overlay = async (vm: string, backingFile: string) => {
      const dir = path.join(workRoot, vm);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'overlay.qcow2'), 'overlay');
      backing.set(path.join(dir, 'overlay.qcow2'), backingFile);
    };
    const run = vi.fn(async (command: string, args: string[]) => {
      expect(command).toBe('qemu-img');
      expect(args.slice(0, 3)).toEqual(['info', '--force-share', '--output=json']);
      const file = backing.get(args[3]);
      if (!file) throw new Error(`qemu-img: Could not open '${args[3]}'`);
      return JSON.stringify({ 'backing-filename': file, 'full-backing-filename': file });
    });
    return { cacheDir, workRoot, oldImage, newImage, overlay, backing, run };
  }

  it('deletes an image that is neither kept nor backing a VM', async () => {
    const { cacheDir, workRoot, oldImage, newImage, run } = await setup('drop');
    await sweepVmImageCache(cacheDir, [NEW], workRoot, { run });
    await expect(fs.stat(oldImage)).rejects.toThrow();
    await expect(fs.stat(path.dirname(oldImage))).rejects.toThrow();
    expect(await fs.readFile(newImage, 'utf8')).toBe('disk-bytes');
  });

  it('keeps every image in keep, reading no overlay', async () => {
    const { cacheDir, workRoot, oldImage, newImage, overlay, run } = await setup('keep');
    await overlay('nosana-vm-abc123', oldImage);
    await sweepVmImageCache(cacheDir, [OLD, NEW], workRoot, { run });
    expect(await fs.readFile(oldImage, 'utf8')).toBe('disk-bytes');
    expect(await fs.readFile(newImage, 'utf8')).toBe('disk-bytes');
    expect(run).not.toHaveBeenCalled();
  });

  it('spares an image a VM overlay still backs', async () => {
    const { cacheDir, workRoot, oldImage, overlay, run } = await setup('backed');
    await overlay('nosana-vm-abc123', oldImage);
    // The image cache sharing the work root is not a VM dir.
    await fs.mkdir(path.join(workRoot, 'nosana-vm-images'));

    await sweepVmImageCache(cacheDir, [NEW], workRoot, { run });
    expect(await fs.readFile(oldImage, 'utf8')).toBe('disk-bytes');
    expect(run).toHaveBeenCalledWith('qemu-img', [
      'info',
      '--force-share',
      '--output=json',
      path.join(workRoot, 'nosana-vm-abc123', 'overlay.qcow2'),
    ]);
  });

  it('spares an image whose lock a live process holds', async () => {
    const { cacheDir, workRoot, oldImage, run } = await setup('locked');
    await fs.writeFile(`${oldImage}.lock`, String(process.pid));

    await sweepVmImageCache(cacheDir, [NEW], workRoot, { run });
    expect(await fs.readFile(oldImage, 'utf8')).toBe('disk-bytes');
    expect(await fs.readFile(`${oldImage}.lock`, 'utf8')).toBe(String(process.pid));
  });

  it('spares a download in progress (a lock and a part file, no image yet)', async () => {
    const { cacheDir, workRoot, oldImage, run } = await setup('downloading');
    await fs.rm(oldImage);
    await fs.writeFile(`${oldImage}.part.123`, 'half');
    await fs.writeFile(`${oldImage}.lock`, String(process.pid));

    await sweepVmImageCache(cacheDir, [NEW], workRoot, { run });
    expect(await fs.readFile(`${oldImage}.part.123`, 'utf8')).toBe('half');
  });

  it('takes over a lock left by a dead process and deletes the image', async () => {
    const { cacheDir, workRoot, oldImage, run } = await setup('stale-lock');
    await fs.writeFile(`${oldImage}.lock`, '2147483646');

    await sweepVmImageCache(cacheDir, [NEW], workRoot, { run });
    await expect(fs.stat(path.dirname(oldImage))).rejects.toThrow();
  });

  it('reads the backing files again under the lock (a boot raced it)', async () => {
    const { cacheDir, workRoot, oldImage, overlay, backing, run } = await setup('raced');
    await overlay('nosana-vm-booting', '/elsewhere.qcow2');
    // A co-tenant's boot puts its overlay over the old image after the first
    // read of the backing files, before the sweep holds the lock.
    let reads = 0;
    run.mockImplementation(async (_command: string, args: string[]) => {
      if (++reads === 2) {
        backing.set(path.join(workRoot, 'nosana-vm-booting', 'overlay.qcow2'), oldImage);
      }
      const file = backing.get(args[3]);
      if (!file) throw new Error(`qemu-img: Could not open '${args[3]}'`);
      return JSON.stringify({ 'backing-filename': file });
    });

    await sweepVmImageCache(cacheDir, [NEW], workRoot, { run });
    expect(await fs.readFile(oldImage, 'utf8')).toBe('disk-bytes');
    expect(await fs.readdir(path.dirname(oldImage))).not.toContain('golden-vm.qcow2.lock');
  });

  it('deletes nothing when an overlay cannot be read', async () => {
    const { cacheDir, workRoot, oldImage, run } = await setup('unreadable');
    await fs.mkdir(path.join(workRoot, 'nosana-vm-broken'));
    await fs.writeFile(path.join(workRoot, 'nosana-vm-broken', 'overlay.qcow2'), '');
    const logs: string[] = [];

    await sweepVmImageCache(cacheDir, [NEW], workRoot, {
      run,
      log: (m) => logs.push(m),
    });
    expect(await fs.readFile(oldImage, 'utf8')).toBe('disk-bytes');
    expect(logs.join('\n')).toMatch(/sweep skipped/);
  });

  it('does nothing without a cache dir', async () => {
    const run = vi.fn();
    await sweepVmImageCache(
      path.join(os.tmpdir(), `nos-vmimg-none-${process.pid}`),
      [],
      os.tmpdir(),
      { run },
    );
    expect(run).not.toHaveBeenCalled();
  });
});
