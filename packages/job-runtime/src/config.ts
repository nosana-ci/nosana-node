import type { JobRuntimeNetwork } from './chain.js';

export type JobRuntimeServerConfig = {
  jobAddress: string;
  network: JobRuntimeNetwork;
  rpcUrl?: string;
  nodeAddress?: string;
  dockerSocket: string;
  port: number;
  dataDir: string;
};

/** The job runtime's configuration from its environment. Throws on a bad one. */
export function readJobRuntimeServerConfig(env: NodeJS.ProcessEnv): JobRuntimeServerConfig {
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
