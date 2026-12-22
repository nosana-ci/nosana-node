import type { JobRuntimeNetwork } from './chain.js';
import {
  JOB_RUNTIME_DATA_DIR,
  JOB_RUNTIME_HOST_DIR,
  JOB_RUNTIME_PORT,
  type JobRuntimeConsole,
  type JobRuntimeKind,
} from './host/contract.js';
import { VOLUME_BINDS_ENABLED, VOLUME_BINDS_VARIABLE } from './host/volumeBindAccess.js';
import {
  DEFAULT_RCLONE_CACHE_MAX_SIZE,
  DEFAULT_RCLONE_IMAGE,
  DEFAULT_RCLONE_MIN_FREE_SPACE,
  parseRcloneSizeBytes,
  type RcloneMountConfig,
} from './provider/rclone/rcloneConfig.js';

/**
 * What the node tells the sidecar: the job, and the host the job runs on. An
 * onchain job's definition, owner and node it resolves itself, onchain; an
 * inline run's is in the seed the node wrote.
 */
export type JobRuntimeServerConfig = {
  jobAddress: string;
  kind: JobRuntimeKind;
  /** The node the job runs on, stamped on every container the sidecar starts. */
  nodeAddress: string;
  network: JobRuntimeNetwork;
  rpcUrl?: string;
  /** The container runtime the node runs on, its socket in the sidecar, and
   * the GPUs and TEE runtime the node offers its jobs. */
  containerRuntime: 'docker' | 'podman';
  dockerSocket: string;
  gpu: string;
  teeRuntime?: string;
  /** Where the job's exposed ports are published, and the frpc image. */
  frp: { serverAddr: string; serverPort: number; containerImage: string; token?: string };
  /** The image that downloads remote resources into volumes. */
  resourceManagerImage: string;
  /** Live rclone FUSE mount configuration for S3-backed job volumes. */
  rcloneMount?: RcloneMountConfig;
  /** Whether the sidecar was started able to mount volumes into running containers. */
  volumeBinds: boolean;
  /** The node's own version, surfaced to workloads as %%global.version%%. */
  nodeVersion: string;
  /** The job's directory the node shares, its socket in it (see host/contract.ts). */
  hostDir: string;
  port: number;
  dataDir: string;
  /** What the console carries (see JobRuntimeConsole). */
  console: JobRuntimeConsole;
};

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function port(value: string | undefined, name: string, fallback: number): number {
  const parsed = Number(value?.trim() || fallback);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`${name} is not a port: ${value}`);
  }
  return parsed;
}

function readValidRcloneSize(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim();
  return trimmed && parseRcloneSizeBytes(trimmed) !== undefined ? trimmed : fallback;
}

function readRcloneMountConfig(env: NodeJS.ProcessEnv): RcloneMountConfig {
  const minDiskGb = env.MIN_DISK_SPACE?.trim();
  const fallbackMinFree =
    minDiskGb && /^\d+$/.test(minDiskGb) ? `${minDiskGb}G` : DEFAULT_RCLONE_MIN_FREE_SPACE;
  const allowPrivateEndpoints =
    env.RCLONE_ALLOW_PRIVATE_ENDPOINTS?.trim().toLowerCase() === 'true';
  return {
    image: env.RCLONE_IMAGE?.trim() || DEFAULT_RCLONE_IMAGE,
    cacheMaxSize: readValidRcloneSize(env.RCLONE_CACHE_MAX_SIZE, DEFAULT_RCLONE_CACHE_MAX_SIZE),
    minFreeSpace: readValidRcloneSize(env.RCLONE_CACHE_MIN_FREE_SPACE, fallbackMinFree),
    ...(allowPrivateEndpoints ? { allowPrivateEndpoints: true } : {}),
  };
}

/** The job runtime's configuration from its environment. Throws on a bad one. */
export function readJobRuntimeServerConfig(env: NodeJS.ProcessEnv): JobRuntimeServerConfig {
  const jobAddress = required(env, 'JOB_ADDRESS');
  const nodeAddress = required(env, 'NODE_ADDRESS');

  const kind = env.JOB_KIND?.trim() || 'onchain';
  if (kind !== 'onchain' && kind !== 'inline') {
    throw new Error(`JOB_KIND must be onchain or inline, not ${kind}`);
  }

  const network = env.NOSANA_NETWORK?.trim() || 'mainnet';
  if (network !== 'mainnet' && network !== 'devnet') {
    throw new Error(`NOSANA_NETWORK must be mainnet or devnet, not ${network}`);
  }

  const consoleOutput = env.JOB_RUNTIME_CONSOLE?.trim() || 'text';
  if (consoleOutput !== 'text' && consoleOutput !== 'entries') {
    throw new Error(`JOB_RUNTIME_CONSOLE must be text or entries, not ${consoleOutput}`);
  }

  const containerRuntime = env.CONTAINER_RUNTIME?.trim() || 'docker';
  if (containerRuntime !== 'docker' && containerRuntime !== 'podman') {
    throw new Error(`CONTAINER_RUNTIME must be docker or podman, not ${containerRuntime}`);
  }

  return {
    jobAddress,
    kind,
    nodeAddress,
    network,
    rpcUrl: env.SOLANA_RPC?.trim() || undefined,
    containerRuntime,
    dockerSocket: env.DOCKER_SOCKET?.trim() || '/var/run/docker.sock',
    gpu: env.GPU?.trim() || 'all',
    teeRuntime: env.TEE_RUNTIME?.trim() || undefined,
    frp: {
      serverAddr: required(env, 'FRP_SERVER_ADDR'),
      serverPort: port(env.FRP_SERVER_PORT, 'FRP_SERVER_PORT', 7000),
      containerImage: required(env, 'FRP_SERVER_IMAGE'),
      token: env.FRP_TOKEN?.trim() || undefined,
    },
    resourceManagerImage: required(env, 'RESOURCE_MANAGER_IMAGE'),
    rcloneMount: readRcloneMountConfig(env),
    volumeBinds: env[VOLUME_BINDS_VARIABLE]?.trim() === VOLUME_BINDS_ENABLED,
    nodeVersion: env.NOSANA_NODE_VERSION?.trim() || '0.0.0',
    hostDir: env.JOB_RUNTIME_HOST_DIR?.trim() || JOB_RUNTIME_HOST_DIR,
    port: port(env.JOB_RUNTIME_PORT, 'JOB_RUNTIME_PORT', JOB_RUNTIME_PORT),
    dataDir: env.JOB_RUNTIME_DATA_DIR?.trim() || JOB_RUNTIME_DATA_DIR,
    console: consoleOutput,
  };
}
