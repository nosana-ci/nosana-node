import { describe, expect, it, vi } from 'vitest';

import { GPU_QUERY_ARGS } from '../gpuStats.js';
import { createGpuSampler } from '../gpuSampler.js';

const GPU0 = 'GPU-aaaaaaaa-0000-0000-0000-000000000000';
const DEVICES = `0, ${GPU0}, 75, 12000, 24576\n`;

describe('createGpuSampler', () => {
  it('takes the devices from nvidia-smi', async () => {
    const run = vi.fn(async () => DEVICES);
    const sample = createGpuSampler({ run, now: () => 0 });

    const devices = (await sample())!;
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(GPU_QUERY_ARGS, 10_000);
    expect(devices.get(GPU0)?.utilization).toBe(75);
  });

  it('shares one reading per window across callers', async () => {
    let now = 0;
    const run = vi.fn(async () => DEVICES);
    const sample = createGpuSampler({ run, now: () => now });

    const [a, b] = await Promise.all([sample(), sample()]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);

    now = 4_999;
    await sample();
    expect(run).toHaveBeenCalledTimes(1);

    now = 5_000;
    await sample();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('runs one reading at a time when it outlasts its window', async () => {
    let now = 0;
    let finish!: (output: string) => void;
    const run = vi.fn(
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    const sample = createGpuSampler({ run, now: () => now });

    const first = sample();
    now = 7_000;
    const second = sample();
    expect(run).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    finish(DEVICES);
    await first;
    now = 12_000;
    void sample();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('yields no reading when nvidia-smi fails or sees no GPU', async () => {
    let now = 0;
    const outputs = [undefined, 'nvidia-smi: not found', ''];
    const run = vi.fn(async () => outputs[0]);
    const sample = createGpuSampler({ run, now: () => (now += 10_000) });

    for (let i = 0; i < outputs.length; i++) {
      expect(await sample()).toBeUndefined();
      outputs.shift();
    }
  });
});
