/** Where the guest finds the job's directory (the sidecar's `/nosana-host`). */
export const GUEST_HOST_DIR = '/var/lib/nosana/host';
/** The job-runtime seed in the guest's job directory. */
export const GUEST_SEED_PATH = `${GUEST_HOST_DIR}/seed.json`;
/** The sidecar's environment, read by the guest launcher (`--env-file`). */
export const GUEST_RUNTIME_ENV_PATH = '/var/lib/nosana/runtime.env';

export interface CloudInitFiles {
  userData: string;
  metaData: string;
}

export interface CloudInitOptions {
  /** The job-runtime seed, as the JSON text the node wrote to the job dir. */
  seed: string;
  /** The sidecar environment (see docs/job-runtime-sidecar.md). */
  env: Record<string, string>;
  /** The `nosana/job-runtime` image the guest pulls and runs. */
  jobRuntimeImage: string;
  /** The host vsock port the guest bridges its `host.sock` to. */
  hostVsockPort: number;
  /** Power cap (watts) the guest applies to each GPU before the runtime starts. */
  gpuPowerLimit?: number;
  instanceId?: string;
  hostname?: string;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `KEY=value` lines, one per variable, as Docker's `--env-file` and systemd's
 * `EnvironmentFile` both read them. Docker takes the value literally (no
 * quoting), so a value cannot carry a newline: refused, as is a bad key.
 */
function envFile(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => {
      if (!ENV_KEY.test(key)) throw new Error(`invalid env name: "${key}"`);
      if (/[\r\n]/.test(value)) {
        throw new Error(`env ${key} must not contain a newline`);
      }
      return `${key}=${value}\n`;
    })
    .join('');
}

/** A cloud-init `write_files` entry, its content base64 so no payload needs YAML escaping. */
function writeFile(path: string, content: string): string[] {
  return [
    `  - path: ${path}`,
    "    permissions: '0600'",
    '    encoding: b64',
    `    content: ${Buffer.from(content, 'utf8').toString('base64')}`,
  ];
}

/**
 * Build the cloud-init NoCloud user-data + meta-data that writes the job's
 * directory into the guest: the seed at {@link GUEST_SEED_PATH} and the
 * runtime's environment at {@link GUEST_RUNTIME_ENV_PATH}. The golden image's
 * units are gated on the seed, so writing the files is all a boot needs. Pure:
 * packaging them into the seed ISO is the hypervisor's job.
 */
export function buildCloudInitSeed(opts: CloudInitOptions): CloudInitFiles {
  const env: Record<string, string> = {
    ...opts.env,
    JOB_RUNTIME_IMAGE: opts.jobRuntimeImage,
    HOST_VSOCK_PORT: String(opts.hostVsockPort),
  };
  if (opts.gpuPowerLimit !== undefined) {
    env.GPU_POWER_LIMIT = String(opts.gpuPowerLimit);
  }

  const userData = [
    '#cloud-config',
    'write_files:',
    ...writeFile(GUEST_SEED_PATH, opts.seed),
    ...writeFile(GUEST_RUNTIME_ENV_PATH, envFile(env)),
    '',
  ].join('\n');

  const metaData = [
    `instance-id: ${opts.instanceId ?? 'nosana-vm'}`,
    `local-hostname: ${opts.hostname ?? 'nosana-vm'}`,
    '',
  ].join('\n');

  return { userData, metaData };
}
