/**
 * Entrypoint of the job runtime sidecar image (see ../Dockerfile).
 *
 * By default it serves the job API's runtime routes for the one job named by
 * `JOB_ADDRESS` (see sidecar/sidecar.ts for the rest of the environment).
 *
 * With `--probe` it is a readiness probe for the image instead: it checks the
 * two things the GPU stats sampling depends on, that the runtime mounted
 * `nvidia-smi` into the container and that `/proc` shows the host's process
 * tree, and prints what it found. Exit code 0 means the image is fit to host
 * the sidecar on this machine.
 */
import { execFile } from 'child_process';
import { readFile } from 'fs/promises';
import { promisify } from 'util';

import { createSidecar, readSidecarConfig } from './sidecar/sidecar.js';

const run = promisify(execFile);

async function probeNvidiaSmi(): Promise<{ ok: boolean; detail: string }> {
  try {
    const { stdout } = await run('nvidia-smi', [
      '--query-gpu=index,name,memory.total',
      '--format=csv,noheader',
    ]);
    return { ok: true, detail: stdout.trim() };
  } catch (error: any) {
    return { ok: false, detail: error?.message ?? String(error) };
  }
}

/**
 * In the host pid namespace pid 1 is the host's init, not this process; in a
 * private namespace this node process is pid 1 itself. Read the way the
 * sampler reads ancestry: straight from `/proc`.
 */
async function probeHostPids(): Promise<{ ok: boolean; detail: string }> {
  try {
    const init = (await readFile('/proc/1/comm', 'utf8')).trim();
    return { ok: process.pid !== 1 && init !== 'node', detail: `pid 1 is ${init}` };
  } catch (error: any) {
    return { ok: false, detail: error?.message ?? String(error) };
  }
}

async function probe(): Promise<never> {
  const [nvidiaSmi, hostPids] = await Promise.all([
    probeNvidiaSmi(),
    probeHostPids(),
  ]);

  console.log(JSON.stringify({ nvidiaSmi, hostPids }, null, 2));

  process.exit(nvidiaSmi.ok && hostPids.ok ? 0 : 1);
}

async function serve(): Promise<void> {
  const config = readSidecarConfig(process.env);
  const sidecar = createSidecar(config);
  const port = await sidecar.start();
  console.log(`job runtime sidecar for ${config.jobAddress} listening on ${port}`);

  process.once('SIGTERM', () => {
    sidecar
      .stop()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  });
}

if (process.argv.includes('--probe')) {
  await probe();
} else {
  await serve().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
