/**
 * Entrypoint of the job runtime sidecar image (see ../Dockerfile).
 *
 * By default it runs the one job named by `JOB_ADDRESS` (see runtime/runJob.ts).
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

import { readJobRuntimeServerConfig } from './config.js';
import { runJob } from './runtime/runJob.js';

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

/** The sidecar runs as the image's unprivileged user, never as root. */
function probeUser(): { ok: boolean; detail: string } {
  const uid = process.getuid?.();
  return { ok: uid !== undefined && uid !== 0, detail: `uid ${uid}` };
}

async function probe(): Promise<never> {
  const [nvidiaSmi, hostPids] = await Promise.all([
    probeNvidiaSmi(),
    probeHostPids(),
  ]);
  const user = probeUser();

  console.log(JSON.stringify({ nvidiaSmi, hostPids, user }, null, 2));

  process.exit(nvidiaSmi.ok && hostPids.ok && user.ok ? 0 : 1);
}

/**
 * Runs the job named by `JOB_ADDRESS` (see config.ts for the rest of the
 * environment) and exits once it is over: its result written, its job API
 * closed. The node waits for this container to exit and takes the job from
 * there.
 *
 * SIGTERM is not the job's stop, which comes from the node over its socket:
 * it is the runtime going away (a daemon restart, a host shutdown). The
 * sidecar exits without ending the job, and resumes it from its data volume
 * when it is started again.
 */
async function serve(): Promise<void> {
  const config = readJobRuntimeServerConfig(process.env);
  const runtime = await runJob(config);

  process.once('SIGTERM', () => {
    console.log(`Interrupted; job ${config.jobAddress} resumes when this runtime starts again`);
    process.exit(143);
  });

  await runtime.done;
  await runtime.close();
  console.log(`Job ${config.jobAddress} is over`);
  process.exit(0);
}

if (process.argv.includes('--probe')) {
  await probe();
} else {
  await serve().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
