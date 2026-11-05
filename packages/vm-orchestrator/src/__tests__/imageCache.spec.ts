import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { cachedImagePath, lockVmImage } from '../imageCache.js';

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
    await (
      await pending
    )();
    expect(second).toBe(true);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

describe('cachedImagePath', () => {
  it('caches an image under a dir named after its URL, by its file name', () => {
    expect(
      cachedImagePath('/cache', 'https://r2.example.com/golden-vm/cuda13-580/golden-vm.qcow2'),
    ).toBe('/cache/https___r2.example.com_golden-vm_cuda13-580_golden-vm.qcow2/golden-vm.qcow2');
  });
});
