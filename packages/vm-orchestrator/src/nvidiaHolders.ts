import fs from 'fs/promises';
import path from 'path';

import { runToCompletion } from './processes.js';

/** Where, under procfs, the nvidia driver describes each GPU it drives. */
const NVIDIA_PROC_GPUS = 'driver/nvidia/gpus';
/** The `Device Minor` line of a GPU's description: its `/dev/nvidia<minor>`. */
const DEVICE_MINOR_RE = /^Device Minor:\s*(\d+)/m;

/**
 * The processes holding an NVIDIA GPU's device file (`/dev/nvidia<minor>`) open, as
 * `<pid> (<command>)`: what would block taking the GPU from the nvidia driver. None when the
 * driver does not describe the GPU.
 */
export async function findNvidiaHolders(bdf: string, procRoot = '/proc'): Promise<string[]> {
  const minor = await readDeviceMinor(bdf, procRoot);
  if (minor === undefined) return [];
  const deviceFile = `/dev/nvidia${minor}`;
  const pids = (await fs.readdir(procRoot)).filter((entry) => /^\d+$/.test(entry));
  const holders = await Promise.all(
    pids.map((pid) => describeIfHolding(pid, deviceFile, procRoot)),
  );
  return holders.filter((holder): holder is string => holder !== undefined);
}

/**
 * Turns persistence mode off for one GPU, so the persistence daemon closes its device; best
 * effort, as a host without the daemon or nvidia-smi has nothing to release.
 */
export async function releaseNvidiaPersistence(bdf: string): Promise<void> {
  try {
    await runToCompletion('nvidia-smi', ['-i', toNvidiaBusId(bdf), '-pm', '0']);
  } catch {
    // No nvidia-smi, or persistence already off: nothing holds the GPU for it.
  }
}

/** A sysfs BDF (`0000:01:00.0`) in nvidia-smi's 8-digit-domain form (`00000000:01:00.0`). */
function toNvidiaBusId(bdf: string): string {
  const [domain, ...rest] = bdf.split(':');
  return [domain.padStart(8, '0'), ...rest].join(':');
}

async function readDeviceMinor(bdf: string, procRoot: string): Promise<number | undefined> {
  try {
    const informationFile = path.join(procRoot, NVIDIA_PROC_GPUS, bdf, 'information');
    const information = await fs.readFile(informationFile, 'utf8');
    const match = DEVICE_MINOR_RE.exec(information);
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** `<pid> (<command>)` when the process has `deviceFile` open; undefined otherwise. */
async function describeIfHolding(
  pid: string,
  deviceFile: string,
  procRoot: string,
): Promise<string | undefined> {
  const fdDir = path.join(procRoot, pid, 'fd');
  let fds: string[];
  try {
    fds = await fs.readdir(fdDir);
  } catch {
    return undefined; // gone, or not ours to read
  }
  for (const fd of fds) {
    const target = await fs.readlink(path.join(fdDir, fd)).catch(() => undefined);
    if (target === deviceFile) return `${pid} (${await readCommand(pid, procRoot)})`;
  }
  return undefined;
}

async function readCommand(pid: string, procRoot: string): Promise<string> {
  try {
    return (await fs.readFile(path.join(procRoot, pid, 'comm'), 'utf8')).trim();
  } catch {
    return 'unknown';
  }
}
