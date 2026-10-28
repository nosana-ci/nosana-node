import { execFile } from 'child_process';

import { GPU_QUERY_ARGS, GpuDevice, parseGpuDevices } from './gpuStats.js';

/** One reading of the host's GPUs, or `undefined` when none could be taken. */
export type GpuSampler = () => Promise<Map<string, GpuDevice> | undefined>;

const SAMPLE_TIMEOUT_MS = 10_000;
/** Every container's stat is emitted on the same 5 s beat, so one reading
 * serves them all. */
const SAMPLE_TTL_MS = 5_000;

/**
 * Runs `nvidia-smi` with `args`. Its output is used whatever the exit code,
 * unless it was killed (timeout) or never started (no `nvidia-smi` mounted).
 * The parser decides whether the output is a reading.
 */
function runNvidiaSmi(
  args: string[],
  timeoutMs: number,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error && (error.killed || typeof error.code !== 'number')) {
          resolve(undefined);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * A sampler that takes at most one reading per {@link SAMPLE_TTL_MS} and
 * hands the same one to every caller in that window. A reading still running
 * when its window ends keeps being handed out until it settles, so at most
 * one `nvidia-smi` run is in flight at a time. A host with no visible GPU (no
 * `nvidia-smi`, or no devices) yields no reading.
 */
export function createGpuSampler({
  run = runNvidiaSmi,
  now = Date.now,
}: {
  run?: (args: string[], timeoutMs: number) => Promise<string | undefined>;
  now?: () => number;
} = {}): GpuSampler {
  let cached:
    | {
        at: number;
        settled: boolean;
        reading: Promise<Map<string, GpuDevice> | undefined>;
      }
    | undefined;

  const sample = async (): Promise<Map<string, GpuDevice> | undefined> => {
    const output = await run(GPU_QUERY_ARGS, SAMPLE_TIMEOUT_MS);
    if (output === undefined) return undefined;
    const devices = parseGpuDevices(output);
    return devices.size === 0 ? undefined : devices;
  };

  return () => {
    const at = now();
    if (!cached || (cached.settled && at - cached.at >= SAMPLE_TTL_MS)) {
      const entry = {
        at,
        settled: false,
        reading: sample()
          .catch(() => undefined)
          .finally(() => {
            entry.settled = true;
          }),
      };
      cached = entry;
    }
    return cached.reading;
  };
}
