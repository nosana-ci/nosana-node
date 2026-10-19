import { Readable } from 'stream';
import { generateKeyPairSync } from 'crypto';
import type { JobDefinition } from '@nosana/sdk';
import type { Container } from 'dockerode';
import type { SshKeyGrant } from '../db/index.js';
import type { RunContainerArgs } from '@nosana/container-orchestrator';
import {
  JOB_LABEL,
  OP_INDEX_LABEL,
  SERVICE_LABEL,
} from '@nosana/container-orchestrator';
import {
  getSshKeyIdentity,
  isValidSshPublicKey,
  MAX_SSH_PUBLIC_KEYS,
  MAX_SSH_PUBLIC_KEYS_BYTES,
  SSH_USERNAME,
} from '@nosana/ssh';

/** Marks an operation's frpc sidecar that also runs sshgw. */
export const SSH_SIDECAR_SERVICE = 'ssh-sidecar';
/** The only user name sshgw accepts; the hostname identifies the job. Shared with the client through @nosana/ssh. */
export const SSH_SIDECAR_USER = SSH_USERNAME;
export const SSH_SIDECAR_KEYS_DIR = '/nosana-ssh';
const SSH_SIDECAR_KEYS_FILE = 'authorized_keys';
const SSH_SIDECAR_HOST_KEY_FILE = 'host_key';
const SSH_AUTHORIZED_KEY_OPTIONS = 'restrict,pty';

/** Runtime label filters that select the running SSH sidecars of a job. */
export function sshSidecarFilters(jobId: string): string[] {
  return [`${JOB_LABEL}=${jobId}`, `${SERVICE_LABEL}=${SSH_SIDECAR_SERVICE}`];
}

/**
 * Turns an operation's frpc sidecar config into its SSH sidecar. sshgw runs
 * next to frpc and needs the runtime socket to exec into the workload; the
 * image's entrypoint publishes the SSH proxy from the job and operation, keeps
 * frpc off the socket and exits when either process stops so the runtime
 * restarts the pair. `prepare` seeds the host key and authorized keys between
 * create and start, so sshgw never answers with a fresh identity or an empty
 * key file.
 */
export function withSshSidecar(
  config: RunContainerArgs,
  sidecar: {
    jobId: string;
    opIndex: number;
    /** Runtime name and the socket path as the daemon sees it on the host. */
    runtime: { name: string; socketPath: string };
    prepare: (container: Container) => Promise<void>;
  },
): RunContainerArgs {
  const socketDest =
    sidecar.runtime.name === 'podman'
      ? '/run/podman/podman.sock'
      : '/var/run/docker.sock';
  return {
    ...config,
    restart_policy: 'on-failure',
    env: {
      ...config.env,
      SSH_GATEWAY_ENABLED: '1',
      SSHGW_JOB_ID: sidecar.jobId,
      SSHGW_OP_INDEX: sidecar.opIndex.toString(),
      DOCKER_HOST: `unix://${socketDest}`,
    },
    volumes: [
      ...(config.volumes ?? []),
      {
        type: 'bind',
        name: sidecar.runtime.socketPath,
        dest: socketDest,
        readonly: true,
      },
    ],
    labels: {
      ...config.labels,
      [JOB_LABEL]: sidecar.jobId,
      [OP_INDEX_LABEL]: sidecar.opIndex.toString(),
      [SERVICE_LABEL]: SSH_SIDECAR_SERVICE,
    },
    security: {
      capDrop: ['AUDIT_WRITE', 'MKNOD', 'NET_RAW'],
      pidsLimit: 128,
    },
    beforeStart: sidecar.prepare,
  };
}

/**
 * The keys a job definition grants at start: deduplicated by identity and
 * dropped as a set if they break the shared limits. The SDK validator only
 * lets `ssh.public_keys` through, so that is the only field read.
 */
export function extractSshPublicKeys(
  jobDefinition: Pick<JobDefinition, 'ssh'>,
): string[] {
  const byIdentity = new Map<string, string>();
  for (const value of jobDefinition.ssh?.public_keys ?? []) {
    const key = typeof value === 'string' ? value.trim() : '';
    if (!isValidSshPublicKey(key)) continue;
    const identity = getSshKeyIdentity(key);
    if (!byIdentity.has(identity)) byIdentity.set(identity, key);
  }
  const keys = [...byIdentity.values()];

  const totalBytes = keys.reduce((sum, key) => sum + Buffer.byteLength(key), 0);
  if (
    keys.length > MAX_SSH_PUBLIC_KEYS ||
    totalBytes > MAX_SSH_PUBLIC_KEYS_BYTES
  ) {
    return [];
  }

  return keys;
}

/** An ed25519 host key as PKCS#8 PEM, which sshgw reads as it is. */
export function generateSshHostKey(): string {
  return generateKeyPairSync('ed25519').privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  }) as string;
}

/**
 * Seeds a created, not yet started sidecar with the job's host key and its
 * current authorized_keys, so sshgw finds both on its first start and never
 * answers with a fresh identity or an empty key file.
 */
export async function seedSshSidecar(
  container: Container,
  seed: { hostKey: string; keys: SshKeyGrant[] },
): Promise<void> {
  await container.putArchive(
    Readable.from(
      createTar([
        {
          name: SSH_SIDECAR_HOST_KEY_FILE,
          content: Buffer.from(seed.hostKey, 'utf8'),
          mode: 0o600,
        },
        {
          name: SSH_SIDECAR_KEYS_FILE,
          content: formatAuthorizedKeys(seed.keys),
          mode: 0o600,
        },
      ]),
    ),
    { path: SSH_SIDECAR_KEYS_DIR },
  );
}

/**
 * Rewrites a sidecar's authorized_keys, whether the sidecar is running or
 * still only created. sshgw re-reads the file on every attempt and enforces
 * expiry-time itself, so no reload or timer is needed; a torn read can only
 * hide a key for an instant, never add one.
 */
export async function replaceSshAuthorizedKeys(
  container: Container,
  keys: SshKeyGrant[],
): Promise<void> {
  await container.putArchive(
    Readable.from(
      createTar([
        {
          name: SSH_SIDECAR_KEYS_FILE,
          content: formatAuthorizedKeys(keys),
          mode: 0o600,
        },
      ]),
    ),
    { path: SSH_SIDECAR_KEYS_DIR },
  );
}

function formatAuthorizedKeys(keys: SshKeyGrant[]): Buffer {
  const lines = keys.map(({ sshPublicKey, expiresAt }) => {
    if (!isValidSshPublicKey(sshPublicKey))
      throw new Error('Invalid SSH public key');
    const expiry =
      expiresAt === undefined
        ? ''
        : `,expiry-time="${new Date(expiresAt)
            .toISOString()
            .slice(0, 19)
            .replace(/[-:T]/g, '')}Z"`;
    return `${SSH_AUTHORIZED_KEY_OPTIONS}${expiry} ${sshPublicKey}`;
  });
  return Buffer.from(lines.length ? `${lines.join('\n')}\n` : '', 'utf8');
}

/**
 * Builds an in-memory POSIX ustar archive of small regular files. Used to
 * ship the key files into the sidecar container via the runtime's putArchive
 * endpoint without pulling in a tar dependency.
 */
export function createTar(
  files: Array<{ name: string; content: Buffer; mode: number }>,
): Buffer {
  // Two zero-filled 512-byte blocks mark the end of the archive.
  const trailer = Buffer.alloc(1024, 0);
  return Buffer.concat([...files.map(tarEntry), trailer]);
}

function tarEntry({
  name,
  content,
  mode,
}: {
  name: string;
  content: Buffer;
  mode: number;
}): Buffer {
  const header = Buffer.alloc(512, 0);

  const writeOctal = (value: number, offset: number, length: number) => {
    // length includes the trailing NUL terminator.
    const str = value.toString(8).padStart(length - 1, '0');
    header.write(`${str}\0`, offset, length, 'ascii');
  };

  header.write(name, 0, 100, 'utf8'); // name
  writeOctal(mode & 0o7777, 100, 8); // mode
  writeOctal(0, 108, 8); // uid
  writeOctal(0, 116, 8); // gid
  writeOctal(content.length, 124, 12); // size
  writeOctal(Math.floor(Date.now() / 1000), 136, 12); // mtime
  header.write('        ', 148, 8, 'ascii'); // checksum placeholder (8 spaces)
  header.write('0', 156, 1, 'ascii'); // typeflag: normal file
  header.write('ustar', 257, 5, 'ascii'); // magic
  header.write('00', 263, 2, 'ascii'); // version

  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  // 6 octal digits, NUL, space.
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

  const paddedContentLength = Math.ceil(content.length / 512) * 512;
  const body = Buffer.alloc(paddedContentLength, 0);
  content.copy(body);

  return Buffer.concat([header, body]);
}
