import {
  JOB_RUNTIME_PORT,
  type JobRuntimeConsole,
  type JobRuntimeKind,
} from '@nosana/job-runtime/host';

/** The frp server a job's sidecar exposes the job API through. */
export interface JobRuntimeFrp {
  /** The frp server's address. */
  serverAddr: string;
  /** The frp server's port. */
  serverPort: number;
  /** The frpc image the sidecar runs. */
  containerImage: string;
}

/** What the node tells every job's sidecar of itself, whatever the job. */
export interface JobRuntimeNodeSettings {
  /** The node's address. */
  nodeAddress: string;
  /** The Nosana network the node is on. */
  network: string;
  /** The node SDK's RPC endpoint, if it has one. */
  rpc?: string;
  /** The frp server the job API is exposed through. */
  frp: JobRuntimeFrp;
  /** The resource manager image the sidecar fetches resources with. */
  resourceManagerImage: string;
  /** The rclone image and VFS cache limits for live S3 mounts. */
  rclone?: {
    containerImage: string;
    cacheMaxSize?: string;
    minFreeSpace?: string;
    allowPrivateEndpoints?: boolean;
  };
  /** The node's version. */
  nodeVersion: string;
}

/** What the sidecar's environment says of the job and the node. */
export interface JobRuntimeEnvSource extends JobRuntimeNodeSettings {
  /** The job's address. */
  jobAddress: string;
  /** Whether the job is onchain or an inline run. */
  kind: JobRuntimeKind;
  /** What its console carries; `entries` for `nosana node run` to render. */
  consoleOutput: JobRuntimeConsole;
}

/**
 * The sidecar's environment as every runtime environment sets it (see
 * docs/job-runtime-sidecar.md, "What the node starts"): the job, the node and what the job's
 * containers are run with. What the sidecar's own host adds (its container runtime, its GPUs)
 * is each environment's.
 */
export function buildJobRuntimeEnv(
  source: JobRuntimeEnvSource,
  nodeEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const { frp, rpc, consoleOutput } = source;
  return {
    ...extraJobRuntimeEnv(nodeEnv),
    JOB_ADDRESS: source.jobAddress,
    JOB_KIND: source.kind,
    NODE_ADDRESS: source.nodeAddress,
    NOSANA_NETWORK: source.network,
    ...(rpc ? { SOLANA_RPC: rpc } : {}),
    FRP_SERVER_ADDR: frp.serverAddr,
    FRP_SERVER_PORT: frp.serverPort.toString(),
    FRP_SERVER_IMAGE: frp.containerImage,
    RESOURCE_MANAGER_IMAGE: source.resourceManagerImage,
    ...rcloneEnv(source.rclone, nodeEnv),
    NOSANA_NODE_VERSION: source.nodeVersion,
    JOB_RUNTIME_PORT: JOB_RUNTIME_PORT.toString(),
    // The entries carry their colours; the container has no terminal.
    ...(consoleOutput === 'entries' ? { JOB_RUNTIME_CONSOLE: 'entries', FORCE_COLOR: '1' } : {}),
  };
}

const EXTRA_ENV_PREFIX = 'JOB_RUNTIME_ENV_';

function rcloneEnv(
  config: JobRuntimeNodeSettings['rclone'],
  nodeEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const image = config?.containerImage ?? nodeEnv.RCLONE_IMAGE?.trim();
  const cacheMaxSize = config?.cacheMaxSize ?? nodeEnv.RCLONE_CACHE_MAX_SIZE?.trim();
  const minFreeSpace =
    config?.minFreeSpace ?? nodeEnv.RCLONE_CACHE_MIN_FREE_SPACE?.trim();
  const allowPrivate =
    config?.allowPrivateEndpoints ??
    nodeEnv.RCLONE_ALLOW_PRIVATE_ENDPOINTS?.trim().toLowerCase() === 'true';
  return {
    ...(image ? { RCLONE_IMAGE: image } : {}),
    ...(cacheMaxSize ? { RCLONE_CACHE_MAX_SIZE: cacheMaxSize } : {}),
    ...(minFreeSpace ? { RCLONE_CACHE_MIN_FREE_SPACE: minFreeSpace } : {}),
    ...(allowPrivate ? { RCLONE_ALLOW_PRIVATE_ENDPOINTS: 'true' } : {}),
  };
}

/** The operator's own settings for the sidecar: `JOB_RUNTIME_ENV_<NAME>` on the node is `<NAME>`. */
function extraJobRuntimeEnv(nodeEnv: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(nodeEnv).flatMap(([key, value]) =>
      key.startsWith(EXTRA_ENV_PREFIX) && value !== undefined
        ? [[key.slice(EXTRA_ENV_PREFIX.length), value]]
        : [],
    ),
  );
}
