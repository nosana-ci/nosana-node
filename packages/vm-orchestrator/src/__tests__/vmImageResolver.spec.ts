import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createVmImageResolver } from '../vmImageResolver.js';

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
    const download = vi.fn();
    const resolve = createVmImageResolver({ cacheDir: tmpCacheDir('local'), download });
    expect(await resolve('/var/lib/nosana/images/img.qcow2')).toBe(
      '/var/lib/nosana/images/img.qcow2',
    );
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
    const entries = await fs.readdir(cacheDir, { recursive: true }).catch(() => [] as string[]);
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

  it('refuses a reference that is neither a local path nor a URL', async () => {
    const resolve = createVmImageResolver({ cacheDir: tmpCacheDir('oci') });
    await expect(resolve('registry.example.com/vm/ubuntu:latest')).rejects.toThrow(
      /unsupported VM image/,
    );
  });
});
