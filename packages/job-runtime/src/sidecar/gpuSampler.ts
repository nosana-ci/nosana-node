import { execFile } from 'child_process';
import { readFile } from 'fs/promises';
import path from 'path';

import {
  GPU_PMON_ARGS,
  GPU_QUERY_ARGS,
  GpuSnapshot,
  MAX_ANCESTRY_DEPTH,
  parseGpuDevices,
  parseGpuProcesses,
} from '../gpu/gpuStats.js';

/** One host-wide GPU reading, or `undefined` when none could be taken. */
export type GpuSampler = () => Promise<GpuSnapshot | undefined>;

const SAMPLE_TIMEOUT_MS = 10_000;
/** Every container's stat is emitted on the same 5 s beat, so one reading
 * serves them all. */
const SAMPLE_TTL_MS = 5_000;

/**
 * Runs `nvidia-smi` with `args`. Its output is used whatever the exit code
 * (pmon exits non-zero where it is unsupported), unless it was killed
 * (timeout) or never started (no `nvidia-smi` mounted). The parsers decide
 * whether the output is a reading.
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

async function readParentPid(
  pid: number,
  procRoot: string,
): Promise<number | undefined> {
  try {
    const status = await readFile(
      path.join(procRoot, String(pid), 'status'),
      'utf8',
    );
    const ppid = /^PPid:\s*(\d+)/m.exec(status)?.[1];
    return ppid === undefined ? undefined : Number(ppid);
  } catch {
    return undefined; // exited mid-walk, or not a readable process
  }
}

/**
 * pid -> parent pid for `pids` and every ancestor up to init, read from
 * `<procRoot>/<pid>/status`. The sidecar shares the host pid namespace, so
 * that is the host's tree, and only the chains the GPU processes sit on are
 * read, never the whole host. A process that is gone by the time its entry is
 * read cuts its chain there: the pids below it keep their parents, the ones
 * above stay unknown, so `isDescendantOf` places the chain under no root.
 */
export async function readAncestry(
  pids: Iterable<number>,
  procRoot = '/proc',
): Promise<Map<number, number>> {
  const parents = new Map<number, number>();
  for (const pid of new Set(pids)) {
    let current = pid;
    for (
      let depth = 0;
      depth < MAX_ANCESTRY_DEPTH && current > 1 && !parents.has(current);
      depth++
    ) {
      const ppid = await readParentPid(current, procRoot);
      if (ppid === undefined) break;
      parents.set(current, ppid);
      current = ppid;
    }
  }
  return parents;
}

/**
 * A sampler that takes at most one reading per {@link SAMPLE_TTL_MS} and
 * hands the same one to every caller in that window. A reading still running
 * when its window ends keeps being handed out until it settles, so at most
 * one pair of `nvidia-smi` runs is in flight at a time. A host with no
 * visible GPU (no `nvidia-smi`, or no devices) yields no reading.
 */
export function createGpuSampler({
  run = runNvidiaSmi,
  now = Date.now,
  procRoot = '/proc',
}: {
  run?: (args: string[], timeoutMs: number) => Promise<string | undefined>;
  now?: () => number;
  procRoot?: string;
} = {}): GpuSampler {
  let cached:
    | {
        at: number;
        settled: boolean;
        reading: Promise<GpuSnapshot | undefined>;
      }
    | undefined;

  const sample = async (): Promise<GpuSnapshot | undefined> => {
    const [deviceOutput, pmonOutput] = await Promise.all([
      run(GPU_QUERY_ARGS, SAMPLE_TIMEOUT_MS),
      run(GPU_PMON_ARGS, SAMPLE_TIMEOUT_MS),
    ]);
    if (deviceOutput === undefined) return undefined;
    const devices = parseGpuDevices(deviceOutput);
    if (devices.size === 0) return undefined;
    const processes = parseGpuProcesses(pmonOutput ?? '', devices);
    const parents = await readAncestry(
      processes.map((process) => process.pid),
      procRoot,
    );
    return { devices, processes, parents };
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
