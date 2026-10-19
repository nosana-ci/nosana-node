import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { GPU_PMON_ARGS, GPU_QUERY_ARGS } from '../../gpu/gpuStats.js';
import { createGpuSampler, readAncestry } from '../gpuSampler.js';

const GPU0 = 'GPU-aaaaaaaa-0000-0000-0000-000000000000';
const DEVICES = `0, ${GPU0}, 75, 12000, 24576\n`;
const PMON = [
  '# gpu         pid   type     sm    mem    enc    dec     fb    command',
  '# Idx           #    C/G      %      %      %      %     MB    name',
  '    0        1200     C     60     40      -      -   8192    python',
  '    0        3000     C     10      5      -      -   1024    python',
  '',
].join('\n');

/** A fake /proc: `status` files with the `PPid:` line for these pids. */
const FAKE_PROC: Record<number, number> = {
  1: 0,
  1000: 1,
  1150: 1000,
  1200: 1150,
  // 3000's parent 2500 has no entry: it exited.
  3000: 2500,
  // A cycle, which /proc cannot show but the walk must survive.
  5: 6,
  6: 5,
};

let procRoot: string;

beforeAll(() => {
  procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-sampler-proc-'));
  for (const [pid, ppid] of Object.entries(FAKE_PROC)) {
    fs.mkdirSync(path.join(procRoot, pid));
    fs.writeFileSync(
      path.join(procRoot, pid, 'status'),
      `Name:\tpython\nState:\tS (sleeping)\nPid:\t${pid}\nPPid:\t${ppid}\n`,
    );
  }
});

afterAll(() => {
  fs.rmSync(procRoot, { recursive: true, force: true });
});

/** A `run` seam answering each nvidia-smi command with a fixed output. */
const nvidiaSmi = (
  outputs: { query?: string; pmon?: string } = { query: DEVICES, pmon: PMON },
) =>
  vi.fn(async (args: string[]) =>
    args === GPU_QUERY_ARGS ? outputs.query : outputs.pmon,
  );

describe('readAncestry', () => {
  it('reads only the chains the given pids sit on', async () => {
    const parents = await readAncestry([1200], procRoot);
    expect([...parents]).toEqual([
      [1200, 1150],
      [1150, 1000],
      [1000, 1],
    ]);
  });

  it('shares an ancestor read between pids and cuts a chain at an exited pid', async () => {
    const parents = await readAncestry([1200, 1150, 3000, 99], procRoot);
    expect(parents.get(3000)).toBe(2500);
    expect(parents.has(2500)).toBe(false);
    expect(parents.has(99)).toBe(false);
    expect(parents.size).toBe(4);
  });

  it('terminates on a cyclic tree', async () => {
    const parents = await readAncestry([5], procRoot);
    expect([...parents]).toEqual([
      [5, 6],
      [6, 5],
    ]);
  });
});

describe('createGpuSampler', () => {
  it('takes the devices and processes from nvidia-smi and their ancestry from /proc', async () => {
    const run = nvidiaSmi();
    const sample = createGpuSampler({ run, now: () => 0, procRoot });

    const snapshot = (await sample())!;
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith(GPU_QUERY_ARGS, 10_000);
    expect(run).toHaveBeenCalledWith(GPU_PMON_ARGS, 10_000);
    expect(snapshot.devices.get(GPU0)?.utilization).toBe(75);
    expect(snapshot.processes.map((p) => p.pid)).toEqual([1200, 3000]);
    expect(snapshot.parents.get(1200)).toBe(1150);
    expect(snapshot.parents.get(1000)).toBe(1);
    expect(snapshot.parents.has(2500)).toBe(false);
  });

  it('shares one reading per window across callers', async () => {
    let now = 0;
    const run = nvidiaSmi();
    const sample = createGpuSampler({ run, now: () => now, procRoot });

    const [a, b] = await Promise.all([sample(), sample()]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(a).toBe(b);

    now = 4_999;
    await sample();
    expect(run).toHaveBeenCalledTimes(2);

    now = 5_000;
    await sample();
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('runs one reading at a time when it outlasts its window', async () => {
    let now = 0;
    let finish!: (output: string) => void;
    const run = vi.fn((args: string[]) =>
      args === GPU_QUERY_ARGS
        ? new Promise<string>((resolve) => (finish = resolve))
        : Promise.resolve(PMON),
    );
    const sample = createGpuSampler({ run, now: () => now, procRoot });

    const first = sample();
    now = 7_000;
    const second = sample();
    expect(run).toHaveBeenCalledTimes(2);
    expect(second).toBe(first);

    finish(DEVICES);
    await first;
    now = 12_000;
    void sample();
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('yields no reading when nvidia-smi fails or sees no GPU', async () => {
    let now = 0;
    const outputs = [undefined, 'nvidia-smi: not found', ''];
    const run = vi.fn(async () => outputs[0]);
    const sample = createGpuSampler({
      run,
      now: () => (now += 10_000),
      procRoot,
    });

    for (let i = 0; i < outputs.length; i++) {
      expect(await sample()).toBeUndefined();
      outputs.shift();
    }
  });

  it('reads the devices without processes when pmon alone fails', async () => {
    const run = nvidiaSmi({ query: DEVICES, pmon: undefined });
    const sample = createGpuSampler({ run, now: () => 0, procRoot });

    const snapshot = (await sample())!;
    expect(snapshot.devices.size).toBe(1);
    expect(snapshot.processes).toEqual([]);
    expect(snapshot.parents.size).toBe(0);
  });
});
