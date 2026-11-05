import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { removeWorkDir, sweepWorkDirs } from '../workDirs.js';

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
});

async function tempRoot(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** A VM work dir with an overlay, last changed `ageMs` ago. */
async function makeWorkDir(workRoot: string, name: string, ageMs = 60 * 60 * 1000) {
  const dir = path.join(workRoot, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'overlay.qcow2'), '');
  const at = new Date(Date.now() - ageMs);
  await fs.utimes(dir, at, at);
  return dir;
}

describe('sweepWorkDirs', () => {
  it('removes an unrecorded, unnamed work dir; keeps the rest', async () => {
    const workRoot = await tempRoot('work-dirs-');
    const recorded = await makeWorkDir(workRoot, 'nosana-vm-recorded');
    const orphan = await makeWorkDir(workRoot, 'nosana-vm-orphan');
    const coTenant = await makeWorkDir(workRoot, 'nosana-vm-cotenant');
    await makeWorkDir(workRoot, 'nosana-vm-booting', 1_000);
    const cache = path.join(workRoot, 'nosana-vm-images');
    await fs.mkdir(path.join(cache, 'golden'), { recursive: true });
    const at = new Date(0);
    await fs.utimes(cache, at, at);
    const commandLines = vi.fn(async () => [
      `qemu-system-x86_64 -drive file=${coTenant}/overlay.qcow2`,
    ]);

    await sweepWorkDirs(workRoot, [`${recorded}/`], commandLines);

    await expect(fs.stat(orphan)).rejects.toThrow();
    // A recorded VM, a co-tenant's VM, one being booted, and the image cache stay.
    expect((await fs.readdir(workRoot)).sort()).toEqual([
      'nosana-vm-booting',
      'nosana-vm-cotenant',
      'nosana-vm-images',
      'nosana-vm-recorded',
    ]);
    expect(await fs.readdir(cache)).toEqual(['golden']);
    expect(commandLines).toHaveBeenCalledOnce();
  });

  it('lists no processes when there is nothing to remove', async () => {
    const workRoot = await tempRoot('work-dirs-');
    await makeWorkDir(workRoot, 'nosana-vm-booting', 1_000);
    const commandLines = vi.fn(async () => []);

    await sweepWorkDirs(workRoot, [], commandLines);

    expect(commandLines).not.toHaveBeenCalled();
  });

  it('removes nothing when the processes cannot be listed', async () => {
    const workRoot = await tempRoot('work-dirs-');
    const orphan = await makeWorkDir(workRoot, 'nosana-vm-orphan');

    await sweepWorkDirs(workRoot, [], async () => undefined);

    expect((await fs.stat(orphan)).isDirectory()).toBe(true);
  });
});

describe('removeWorkDir', () => {
  it('removes a VM work dir and refuses anything else', async () => {
    const root = await tempRoot('qemu-hv-rm-');
    const dir = path.join(root, 'nosana-vm-abc123');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'overlay.qcow2'), 'x');
    await removeWorkDir(dir);
    expect(await fs.readdir(root)).toEqual([]);
    await expect(removeWorkDir(root)).rejects.toThrow(/not a VM work dir/);
  });
});
