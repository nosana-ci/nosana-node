import { describe, expect, it } from 'vitest';
import {
  buildCloudInitSeed,
  GUEST_RUNTIME_ENV_PATH,
  GUEST_SEED_PATH,
  type CloudInitOptions,
} from '../buildCloudInit.js';

const seed = JSON.stringify({
  version: 1,
  definition: { ops: [{ args: { cmd: "echo 'a: b' | tee x\n#!" } }] },
});

const base: CloudInitOptions = {
  seed,
  env: { JOB_ADDRESS: 'Job111', JOB_KIND: 'onchain', NOSANA_NETWORK: 'devnet' },
  jobRuntimeImage: 'nosana/job-runtime:1.2.3',
  hostVsockPort: 9503,
};

/** The files write_files writes, decoded: path → content. */
function writtenFiles(userData: string): Record<string, string> {
  const files: Record<string, string> = {};
  const entry =
    / {2}- path: (\S+)\n {4}permissions: '0600'\n {4}encoding: b64\n {4}content: (\S+)/g;
  for (const [, path, content] of userData.matchAll(entry)) {
    files[path] = Buffer.from(content, 'base64').toString('utf8');
  }
  return files;
}

describe('buildCloudInitSeed', () => {
  it('writes the seed and the runtime env, and nothing else', () => {
    const { userData } = buildCloudInitSeed(base);
    expect(userData.startsWith('#cloud-config\nwrite_files:\n')).toBe(true);
    expect(Object.keys(writtenFiles(userData))).toEqual([
      GUEST_SEED_PATH,
      GUEST_RUNTIME_ENV_PATH,
    ]);
    expect(GUEST_SEED_PATH).toBe('/var/lib/nosana/host/seed.json');
    expect(GUEST_RUNTIME_ENV_PATH).toBe('/var/lib/nosana/runtime.env');
    // The guest's units run the job; the seed only writes files.
    expect(userData).not.toContain('runcmd');
    expect(userData).not.toContain('ssh_authorized_keys');
  });

  it('carries the seed byte for byte, whatever it contains', () => {
    const files = writtenFiles(buildCloudInitSeed(base).userData);
    expect(files[GUEST_SEED_PATH]).toBe(seed);
  });

  it('writes the caller env plus the image, the host vsock port and the power cap', () => {
    const files = writtenFiles(
      buildCloudInitSeed({ ...base, gpuPowerLimit: 300 }).userData,
    );
    expect(files[GUEST_RUNTIME_ENV_PATH]).toBe(
      [
        'JOB_ADDRESS=Job111',
        'JOB_KIND=onchain',
        'NOSANA_NETWORK=devnet',
        'JOB_RUNTIME_IMAGE=nosana/job-runtime:1.2.3',
        'HOST_VSOCK_PORT=9503',
        'GPU_POWER_LIMIT=300',
        '',
      ].join('\n'),
    );
  });

  it('leaves GPU_POWER_LIMIT out without a power cap', () => {
    const files = writtenFiles(buildCloudInitSeed(base).userData);
    expect(files[GUEST_RUNTIME_ENV_PATH]).not.toContain('GPU_POWER_LIMIT');
  });

  it('writes values literally, as docker --env-file reads them', () => {
    const files = writtenFiles(
      buildCloudInitSeed({
        ...base,
        env: { SOLANA_RPC: 'https://rpc.example/?api-key=a b"c' },
      }).userData,
    );
    expect(files[GUEST_RUNTIME_ENV_PATH]).toContain(
      'SOLANA_RPC=https://rpc.example/?api-key=a b"c\n',
    );
  });

  it('refuses a value with a newline or a bad name', () => {
    expect(() =>
      buildCloudInitSeed({ ...base, env: { A: 'x\nB=y' } }),
    ).toThrow(/newline/);
    expect(() => buildCloudInitSeed({ ...base, env: { 'A B': 'x' } })).toThrow(
      /invalid env name/,
    );
  });

  it('sets instance-id and hostname in meta-data', () => {
    const { metaData } = buildCloudInitSeed({
      ...base,
      instanceId: 'job-1',
      hostname: 'host-a',
    });
    expect(metaData).toBe('instance-id: job-1\nlocal-hostname: host-a\n');
    expect(buildCloudInitSeed(base).metaData).toBe(
      'instance-id: nosana-vm\nlocal-hostname: nosana-vm\n',
    );
  });
});
