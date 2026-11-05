/** Where the guest finds the job's directory (the sidecar's `/nosana-host`). */
export const GUEST_HOST_DIR = '/var/lib/nosana/host';
/** The job-runtime seed in the guest's job directory. */
export const GUEST_SEED_PATH = `${GUEST_HOST_DIR}/seed.json`;
/** The sidecar's environment, read by the guest launcher (`--env-file`). */
export const GUEST_RUNTIME_ENV_PATH = '/var/lib/nosana/runtime.env';

/** NoCloud meta-data, the same for every VM. */
const META_DATA = 'instance-id: nosana-vm\nlocal-hostname: nosana-vm\n';
/** A variable name Docker and systemd both accept. */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The two files of a cloud-init NoCloud seed. */
export interface CloudInitFiles {
  /** `#cloud-config` that writes the job's directory into the guest. */
  userData: string;
  /** The instance id and hostname. */
  metaData: string;
}

/** What cloud-init writes into the guest. */
export interface CloudInitOptions {
  /** The job-runtime seed, as the JSON text the node wrote to the job dir. */
  seed: string;
  /**
   * The sidecar environment (see docs/job-runtime-sidecar.md), with the guest's
   * own keys (`JOB_RUNTIME_IMAGE`, `GPU_POWER_LIMIT`) set by the node.
   */
  env: Record<string, string>;
  /** The host vsock port the guest bridges its `host.sock` to. */
  hostVsockPort: number;
}

/**
 * Build the cloud-init NoCloud user-data + meta-data that writes the job's
 * directory into the guest: the seed at {@link GUEST_SEED_PATH} and the
 * runtime's environment at {@link GUEST_RUNTIME_ENV_PATH}. The golden image's
 * units are gated on the seed, so writing the files is all a boot needs. Pure:
 * packaging them into the seed ISO is the hypervisor's job.
 */
export function buildCloudInitSeed(opts: CloudInitOptions): CloudInitFiles {
  const { seed, env, hostVsockPort } = opts;
  const runtimeEnv = { ...env, HOST_VSOCK_PORT: String(hostVsockPort) };
  const userData = [
    '#cloud-config',
    'write_files:',
    ...writeFileEntry(GUEST_SEED_PATH, seed),
    ...writeFileEntry(GUEST_RUNTIME_ENV_PATH, formatEnvFile(runtimeEnv)),
    '',
  ].join('\n');
  return { userData, metaData: META_DATA };
}

/** A cloud-init `write_files` entry, its content base64 so no payload needs YAML escaping. */
function writeFileEntry(path: string, content: string): string[] {
  return [
    `  - path: ${path}`,
    "    permissions: '0600'",
    '    encoding: b64',
    `    content: ${Buffer.from(content, 'utf8').toString('base64')}`,
  ];
}

/**
 * `KEY=value` lines, one per variable, as Docker's `--env-file` and systemd's
 * `EnvironmentFile` both read them. Docker takes the value literally (no
 * quoting), so a value cannot carry a newline: refused, as is a bad name.
 */
function formatEnvFile(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([name, value]) => formatEnvLine(name, value))
    .join('');
}

function formatEnvLine(name: string, value: string): string {
  if (!ENV_NAME_PATTERN.test(name)) throw new Error(`invalid env name: "${name}"`);
  if (/[\r\n]/.test(value)) throw new Error(`env ${name} must not contain a newline`);
  return `${name}=${value}\n`;
}
