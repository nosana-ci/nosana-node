import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import {
  createVmImageResolver,
  lockVmImage,
  sweepVmImageCache,
} from '../vmImageResolver.js';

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

describe('createVmImageResolver', () => {
  it('passes a local path straight through', async () => {
    const run = vi.fn(async () => {
      throw new Error('should not pull a local path');
    });
    const download = vi.fn();
    const resolve = createVmImageResolver({ run, download });
    expect(await resolve('/var/lib/nosana/images/img.qcow2')).toBe(
      '/var/lib/nosana/images/img.qcow2',
    );
    expect(run).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it('downloads an http(s) image, returns its path, and caches it', async () => {
    const cacheDir = tmpCacheDir('https');
    const download = vi.fn(async (_url: string, dest: string) => {
      await fs.writeFile(dest, 'fake-image');
    });
    const fetchChecksum = vi.fn(async () => undefined); // none published

    const resolve = createVmImageResolver({ cacheDir, download, fetchChecksum });
    const url = 'https://cloud-images.example.com/jammy-server-cloudimg-amd64.img';

    const resolved = await resolve(url);
    expect(resolved.endsWith('jammy-server-cloudimg-amd64.img')).toBe(true);
    expect(download).toHaveBeenCalledOnce();

    await resolve(url); // cache hit
    expect(download).toHaveBeenCalledOnce();
  });

  it('verifies a published sha256 and resolves on match', async () => {
    const cacheDir = tmpCacheDir('https-ok');
    const content = 'golden-vm-bytes';
    const download = vi.fn(async (_url: string, dest: string) => {
      await fs.writeFile(dest, content);
    });
    const fetchChecksum = vi.fn(async () => sha256(content));

    const resolve = createVmImageResolver({ cacheDir, download, fetchChecksum });
    const url = 'https://r2.example.com/golden-vm/cuda13-580/golden-vm.qcow2';

    const resolved = await resolve(url);
    expect(resolved.endsWith('golden-vm.qcow2')).toBe(true);
    expect(fetchChecksum).toHaveBeenCalledWith(url);
  });

  it('rejects and caches nothing on a checksum mismatch', async () => {
    const cacheDir = tmpCacheDir('https-bad');
    const download = vi.fn(async (_url: string, dest: string) => {
      await fs.writeFile(dest, 'tampered-bytes');
    });
    const fetchChecksum = vi.fn(async () => sha256('the-real-bytes'));

    const resolve = createVmImageResolver({ cacheDir, download, fetchChecksum });
    const url = 'https://r2.example.com/golden-vm/cuda13-580/golden-vm.qcow2';

    await expect(resolve(url)).rejects.toThrow(/checksum mismatch/);

    // Neither the final image nor the .part temp survives a failed verify.
    // (Only count regular files — the cache subdir name itself ends in .qcow2.)
    const entries = await fs
      .readdir(cacheDir, { recursive: true })
      .catch(() => [] as string[]);
    const files: string[] = [];
    for (const e of entries) {
      const st = await fs.stat(path.join(cacheDir, String(e))).catch(() => null);
      if (st?.isFile()) files.push(String(e));
    }
    expect(files).toEqual([]);
  });

  it('serves the cache when the published sha256 is unchanged', async () => {
    const cacheDir = tmpCacheDir('https-stable');
    const content = 'golden-stable';
    const download = vi.fn(async (_url: string, dest: string) => {
      await fs.writeFile(dest, content);
    });
    const fetchChecksum = vi.fn(async () => sha256(content));

    const resolve = createVmImageResolver({ cacheDir, download, fetchChecksum });
    const url = 'https://r2.example.com/golden-vm/dev/golden-vm-dev.qcow2';

    await resolve(url);
    await resolve(url); // sha256 unchanged → still a true cache hit
    expect(download).toHaveBeenCalledOnce();
  });

  it('refetches when the same URL is re-published with a new sha256', async () => {
    const cacheDir = tmpCacheDir('https-republish');
    let content = 'golden-v1';
    const download = vi.fn(async (_url: string, dest: string) => {
      await fs.writeFile(dest, content);
    });
    let published = sha256('golden-v1');
    const fetchChecksum = vi.fn(async () => published);

    const resolve = createVmImageResolver({ cacheDir, download, fetchChecksum });
    const url = 'https://r2.example.com/golden-vm/dev/golden-vm-dev.qcow2';

    const first = await resolve(url);
    expect(await fs.readFile(first, 'utf8')).toBe('golden-v1');
    expect(download).toHaveBeenCalledOnce();

    // Same URL/key, new image published (new bytes + new published sha256).
    content = 'golden-v2';
    published = sha256('golden-v2');

    const second = await resolve(url);
    expect(download).toHaveBeenCalledTimes(2); // detected the change, refetched
    expect(await fs.readFile(second, 'utf8')).toBe('golden-v2');
  });

  it('refetches a cached image with no recorded digest when the sha256 differs', async () => {
    // A node warmed by an older resolver has no `.sha256` sidecar; it must still
    // detect a same-URL re-publish by hashing its cached copy (warm-node recovery).
    const cacheDir = tmpCacheDir('https-nodigest');
    let content = 'stale-golden';
    const download = vi.fn(async (_url: string, dest: string) => {
      await fs.writeFile(dest, content);
    });
    let published = sha256('stale-golden');
    const fetchChecksum = vi.fn(async () => published);

    const resolve = createVmImageResolver({ cacheDir, download, fetchChecksum });
    const url = 'https://r2.example.com/golden-vm/dev/golden-vm-dev.qcow2';

    const first = await resolve(url);
    await fs.rm(`${first}.sha256`, { force: true }); // simulate the older cache

    content = 'new-golden';
    published = sha256('new-golden');

    const second = await resolve(url);
    expect(download).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(second, 'utf8')).toBe('new-golden');
  });

  it('downloads a new image once when several resolves race for it (shared host cache)', async () => {
    const cacheDir = tmpCacheDir('https-race');
    const download = vi.fn(async (_url: string, dest: string) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await fs.writeFile(dest, 'disk-bytes');
    });
    const fetchChecksum = vi.fn(async () => sha256('disk-bytes'));
    const url = 'https://r2.example.com/golden-vm/cuda13-580/golden-vm.qcow2';

    // Separate resolvers stand in for separate node processes on one host.
    const paths = await Promise.all(
      Array.from({ length: 4 }, () =>
        createVmImageResolver({ cacheDir, download, fetchChecksum })(url),
      ),
    );

    expect(download).toHaveBeenCalledTimes(1);
    expect(new Set(paths).size).toBe(1);
    expect(await fs.readFile(paths[0], 'utf8')).toBe('disk-bytes');
    // No lock or temp file is left behind.
    expect((await fs.readdir(path.dirname(paths[0]))).sort()).toEqual([
      'golden-vm.qcow2',
      'golden-vm.qcow2.sha256',
    ]);
  });

  it('takes over a download lock left by a dead process', async () => {
    const cacheDir = tmpCacheDir('https-stale-lock');
    const url = 'https://r2.example.com/golden-vm/cuda13-580/golden-vm.qcow2';
    const resolve = createVmImageResolver({
      cacheDir,
      download: async (_url, dest) => fs.writeFile(dest, 'disk-bytes'),
      fetchChecksum: async () => sha256('disk-bytes'),
    });
    const dir = path.join(cacheDir, 'https___r2.example.com_golden-vm_cuda13-580_golden-vm.qcow2');
    await fs.mkdir(dir, { recursive: true });
    // A PID far beyond any real one: its owner is certainly gone.
    await fs.writeFile(path.join(dir, 'golden-vm.qcow2.lock'), '2147483646');

    const file = await resolve(url);

    expect(await fs.readFile(file, 'utf8')).toBe('disk-bytes');
    expect(await fs.readdir(dir)).not.toContain('golden-vm.qcow2.lock');
  });

  it('waits for a live download lock instead of breaking it', async () => {
    const cacheDir = tmpCacheDir('https-live-lock');
    const url = 'https://r2.example.com/golden-vm/cuda13-580/golden-vm.qcow2';
    const download = vi.fn(async (_url: string, dest: string) => fs.writeFile(dest, 'disk-bytes'));
    const resolve = createVmImageResolver({
      cacheDir,
      download,
      fetchChecksum: async () => sha256('disk-bytes'),
    });
    const dir = path.join(cacheDir, 'https___r2.example.com_golden-vm_cuda13-580_golden-vm.qcow2');
    const lock = path.join(dir, 'golden-vm.qcow2.lock');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(lock, String(process.pid)); // held by a live process

    const pending = resolve(url);
    await new Promise((r) => setTimeout(r, 200));
    expect(download).not.toHaveBeenCalled();

    // The holder finishes: publishes the image, then releases its lock.
    await fs.writeFile(path.join(dir, 'golden-vm.qcow2'), 'disk-bytes');
    await fs.writeFile(path.join(dir, 'golden-vm.qcow2.sha256'), sha256('disk-bytes'));
    await fs.rm(lock);

    expect(await pending).toBe(path.join(dir, 'golden-vm.qcow2'));
    expect(download).not.toHaveBeenCalled();
  });

  it('pulls an OCI ref via oras and returns the extracted disk path', async () => {
    const cacheDir = tmpCacheDir('oci');
    const run = vi.fn(async (_cmd: string, args: string[]) => {
      const dest = args[args.indexOf('--output') + 1];
      await fs.writeFile(path.join(dest, 'disk.qcow2'), 'fake-image');
    });

    const resolve = createVmImageResolver({ cacheDir, run });
    const resolved = await resolve('registry.example.com/vm/ubuntu:latest');

    expect(resolved.endsWith('disk.qcow2')).toBe(true);
    expect(run.mock.calls[0][1]).toEqual([
      'pull',
      'registry.example.com/vm/ubuntu:latest',
      '--output',
      expect.any(String),
    ]);

    await resolve('registry.example.com/vm/ubuntu:latest'); // cache hit
    expect(run).toHaveBeenCalledOnce();
  });

  it('throws when an OCI artifact carries no disk image', async () => {
    const cacheDir = tmpCacheDir('empty');
    const run = vi.fn(async () => {
      /* writes nothing */
    });

    const resolve = createVmImageResolver({ cacheDir, run });
    await expect(
      resolve('registry.example.com/vm/empty:latest'),
    ).rejects.toThrow(/no disk image/);
  });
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

  it('keeps every image in keep', async () => {
    const { cacheDir, workRoot, oldImage, newImage, run } = await setup('keep');
    await sweepVmImageCache(cacheDir, [OLD, NEW], workRoot, { run });
    expect(await fs.readFile(oldImage, 'utf8')).toBe('disk-bytes');
    expect(await fs.readFile(newImage, 'utf8')).toBe('disk-bytes');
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
    const { cacheDir, workRoot, oldImage, overlay, backing, run } =
      await setup('raced');
    await overlay('nosana-vm-booting', '/elsewhere.qcow2');
    // A co-tenant's boot puts its overlay over the old image after the first
    // read of the backing files, before the sweep holds the lock.
    let reads = 0;
    run.mockImplementation(async (_command: string, args: string[]) => {
      if (++reads === 2) {
        backing.set(
          path.join(workRoot, 'nosana-vm-booting', 'overlay.qcow2'),
          oldImage,
        );
      }
      const file = backing.get(args[3])!;
      return JSON.stringify({ 'backing-filename': file });
    });

    await sweepVmImageCache(cacheDir, [NEW], workRoot, { run });
    expect(await fs.readFile(oldImage, 'utf8')).toBe('disk-bytes');
    expect(await fs.readdir(path.dirname(oldImage))).not.toContain(
      'golden-vm.qcow2.lock',
    );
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

describe('lockVmImage', () => {
  it('waits for a live holder and releases its own lock', async () => {
    const dir = tmpCacheDir('lock');
    await fs.mkdir(dir, { recursive: true });
    const image = path.join(dir, 'golden-vm.qcow2');

    const release = await lockVmImage(image);
    expect(await fs.readFile(`${image}.lock`, 'utf8')).toBe(String(process.pid));
    let second = false;
    const pending = lockVmImage(image).then((r) => {
      second = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(second).toBe(false);

    await release();
    await (await pending)();
    expect(second).toBe(true);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
