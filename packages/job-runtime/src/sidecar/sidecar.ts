import { EventEmitter } from 'events';
import { DockerContainerOrchestration } from '@nosana/container-orchestrator';

import type { JobRuntimeDeps } from '../types.js';
import { createSidecarChain, servesOneJob, SidecarNetwork } from './chain.js';
import { createGpuSampler } from './gpuSampler.js';
import { JobRuntimeServer } from './JobRuntimeServer.js';
import { RuntimeFlowStore } from './RuntimeFlowStore.js';
import {
  ContainerRuntime,
  RuntimeTaskView,
  runtimeTaskSource,
} from './RuntimeTaskView.js';
import { SidecarSshAccess } from './SidecarSshAccess.js';
import { createSidecarTerminal } from './terminal.js';

export type SidecarConfig = {
  jobAddress: string;
  network: SidecarNetwork;
  rpcUrl?: string;
  nodeAddress?: string;
  dockerSocket: string;
  port: number;
  dataDir: string;
};

/**
 * How often SSH key changes made through the sidecar are applied to SSH
 * sidecars the node created since, on the same beat as container discovery.
 */
const SSH_RECONCILE_INTERVAL_MS = 2000;

/** The sidecar's configuration from its environment. Throws on a bad one. */
export function readSidecarConfig(env: NodeJS.ProcessEnv): SidecarConfig {
  const jobAddress = env.JOB_ADDRESS?.trim();
  if (!jobAddress) throw new Error('JOB_ADDRESS is required');

  const network = env.NOSANA_NETWORK?.trim() || 'mainnet';
  if (network !== 'mainnet' && network !== 'devnet') {
    throw new Error(`NOSANA_NETWORK must be mainnet or devnet, not ${network}`);
  }

  const port = Number(env.JOB_RUNTIME_PORT?.trim() || 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`JOB_RUNTIME_PORT is not a port: ${env.JOB_RUNTIME_PORT}`);
  }

  return {
    jobAddress,
    network,
    rpcUrl: env.SOLANA_RPC?.trim() || undefined,
    nodeAddress: env.NODE_ADDRESS?.trim() || undefined,
    dockerSocket: env.DOCKER_SOCKET?.trim() || '/var/run/docker.sock',
    port,
    dataDir: env.JOB_RUNTIME_DATA_DIR?.trim() || '/nosana-job-runtime',
  };
}

/** Wires the job API's runtime routes to the container runtime. */
export function createSidecar(
  config: SidecarConfig,
  // The sidecar only lists containers and takes handles, which podman's
  // socket answers over the Docker API too, so one orchestrator serves both.
  docker: ContainerRuntime = new DockerContainerOrchestration(config.dockerSocket, 'all'),
) {
  const view = new RuntimeTaskView(docker, config.jobAddress, {
    gpu: createGpuSampler(),
  });
  const ssh = new SidecarSshAccess(docker, config.dataDir);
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
  const chain = createSidecarChain(config.network, config.rpcUrl);
  const deps: JobRuntimeDeps = {
    auth: chain.auth,
    chainJobs: servesOneJob(config.jobAddress, chain.chainJobs),
    flows: new RuntimeFlowStore(config.jobAddress, () => view.getStatus()),
    tasks: runtimeTaskSource(config.jobAddress, view),
    events: new EventEmitter(),
    ssh,
    terminal: createSidecarTerminal(docker),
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
