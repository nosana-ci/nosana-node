import fs from 'fs/promises';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { findNvidiaHolders } from '../nvidiaHolders.js';
import { tempRoot } from './hypervisorHarness.js';

const GPU = '0000:01:00.0';

/** A fake procfs: the driver's description of GPU (minor 1), and processes with open files. */
async function fakeProc(processes: Record<string, { comm: string; files: string[] }>) {
  const procRoot = await tempRoot('proc-');
  const gpuDir = path.join(procRoot, 'driver', 'nvidia', 'gpus', GPU);
  await fs.mkdir(gpuDir, { recursive: true });
  await fs.writeFile(
    path.join(gpuDir, 'information'),
    'Model: GeForce RTX 3070\nDevice Minor: 1\n',
  );
  for (const [pid, { comm, files }] of Object.entries(processes)) {
    await fs.mkdir(path.join(procRoot, pid, 'fd'), { recursive: true });
    await fs.writeFile(path.join(procRoot, pid, 'comm'), `${comm}\n`);
    for (const [fd, file] of files.entries()) {
      await fs.symlink(file, path.join(procRoot, pid, 'fd', String(fd)));
    }
  }
  return procRoot;
}

describe('findNvidiaHolders', () => {
  it('names the processes holding the GPU’s own device file', async () => {
    const procRoot = await fakeProc({
      '812': { comm: 'Xorg', files: ['/dev/nvidiactl', '/dev/nvidia1'] },
      '900': { comm: 'python3', files: ['/dev/nvidia0'] }, // another GPU
      '901': { comm: 'bash', files: ['/dev/pts/0'] },
    });

    expect(await findNvidiaHolders(GPU, procRoot)).toEqual(['812 (Xorg)']);
  });

  it('finds none for a GPU the nvidia driver does not describe', async () => {
    const procRoot = await fakeProc({ '812': { comm: 'Xorg', files: ['/dev/nvidia1'] } });

    expect(await findNvidiaHolders('0000:02:00.0', procRoot)).toEqual([]);
  });
});
