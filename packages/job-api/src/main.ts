/**
 * Entrypoint of the job API sidecar image (see ../Dockerfile).
 *
 * Until the single-job API server lands, this is a readiness probe for the
 * image: it checks the two things the GPU stats sampling depends on, that the
 * runtime mounted `nvidia-smi` into the container and that the host's process
 * tree is visible, and prints what it found. Exit code 0 means the image is
 * fit to host the sidecar on this machine.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';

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
 * private namespace this node process is pid 1 itself.
 */
async function probeHostPids(): Promise<{ ok: boolean; detail: string }> {
  try {
    const { stdout } = await run('ps', ['-o', 'comm=', '-p', '1']);
    const init = stdout.trim();
    return { ok: process.pid !== 1 && init !== 'node', detail: `pid 1 is ${init}` };
  } catch (error: any) {
    return { ok: false, detail: error?.message ?? String(error) };
  }
}

const [nvidiaSmi, hostPids] = await Promise.all([
  probeNvidiaSmi(),
  probeHostPids(),
]);

console.log(JSON.stringify({ nvidiaSmi, hostPids }, null, 2));

process.exit(nvidiaSmi.ok && hostPids.ok ? 0 : 1);
