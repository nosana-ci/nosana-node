/**
 * Entrypoint of the job runtime sidecar image (see ../Dockerfile).
 *
 * By default it serves the job API's runtime routes for the one job named by
 * `JOB_ADDRESS` (see config.ts for the rest of the environment).
 *
 * With `--probe` it is a readiness probe for the image instead: it checks the
 * two things the GPU stats sampling depends on, that the runtime mounted
 * `nvidia-smi` into the container and that `/proc` shows the host's process
 * tree, and prints what it found. Exit code 0 means the image is fit to host
 * the sidecar on this machine.
 */
import { execFile } from 'child_process';
import { EventEmitter } from 'events';
import { readFile } from 'fs/promises';
import { promisify } from 'util';
import { DockerContainerOrchestration } from '@nosana/container-orchestrator';

import type { JobRuntimeDeps } from './api/types.js';
import { createGpuSampler } from './api/runtime/gpuSampler.js';
import { RuntimeFlowStore } from './api/runtime/RuntimeFlowStore.js';
import {
  ContainerRuntime,
  RuntimeTaskView,
  runtimeTaskSource,
} from './api/runtime/RuntimeTaskView.js';
import { RuntimeSshAccess } from './api/runtime/RuntimeSshAccess.js';
import { createRuntimeTerminal } from './api/runtime/terminal.js';
import { createJobRuntimeChain, servesOneJob } from './chain.js';
import { JobRuntimeServerConfig, readJobRuntimeServerConfig } from './config.js';
import { JobRuntimeServer } from './server.js';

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

/**
 * How often SSH key changes made through the sidecar are applied to SSH
 * sidecars the node created since, on the same beat as container discovery.
 */
const SSH_RECONCILE_INTERVAL_MS = 2000;

/** Wires the job API's runtime routes to the container runtime socket. */
export function createJobRuntime(
  config: JobRuntimeServerConfig,
  // The sidecar only lists containers and takes handles, which podman's
  // socket answers over the Docker API too, so one orchestrator serves both.
  docker: ContainerRuntime = new DockerContainerOrchestration(config.dockerSocket, 'all'),
) {
  const view = new RuntimeTaskView(docker, config.jobAddress, {
    gpu: createGpuSampler(),
  });
  const ssh = new RuntimeSshAccess(docker, config.dataDir);
  let reconcileTimer: NodeJS.Timeout | undefined;
  let reconciling = false;
  const reconcile = () => {
    if (reconciling) return;
    reconciling = true;
    ssh
      .reconcile(config.jobAddress)
      .catch(() => undefined) // retried on the next beat
      .finally(() => {
        reconciling = false;
      });
  };
  const chain = createJobRuntimeChain(config.network, config.rpcUrl);
  const deps: JobRuntimeDeps = {
    auth: chain.auth,
    chainJobs: servesOneJob(config.jobAddress, chain.chainJobs),
    flows: new RuntimeFlowStore(config.jobAddress, () => view.getStatus()),
    tasks: runtimeTaskSource(config.jobAddress, view),
    events: new EventEmitter(),
    ssh,
    terminal: createRuntimeTerminal(docker),
    network: config.network,
    nodeAddress: config.nodeAddress,
  };
  const server = new JobRuntimeServer(deps, config.jobAddress);

  return {
    async start(): Promise<number> {
      await view.start();
      reconcileTimer ??= setInterval(reconcile, SSH_RECONCILE_INTERVAL_MS);
      return server.listen(config.port);
    },
    async stop(): Promise<void> {
      clearInterval(reconcileTimer);
      reconcileTimer = undefined;
      view.stop();
      await server.close();
    },
  };
}

async function serve(): Promise<void> {
  const config = readJobRuntimeServerConfig(process.env);
  const runtime = createJobRuntime(config);
  const port = await runtime.start();
  console.log(`job runtime sidecar for ${config.jobAddress} listening on ${port}`);

  process.once('SIGTERM', () => {
    runtime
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
