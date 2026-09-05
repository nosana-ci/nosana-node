import { Readable } from 'stream';
import { generateKeyPairSync, randomUUID } from 'crypto';
import type { SshKeyGrant } from '../db/index.js';
import type { Container } from 'dockerode';

export const SSH_JOB_LABEL = 'com.nosana.job';
export const SSH_OP_LABEL = 'com.nosana.op';
export const SSH_OP_INDEX_LABEL = 'com.nosana.opIndex';
export const SSH_SERVICE_LABEL = 'com.nosana.service';
export const SSH_SIDECAR_SERVICE = 'ssh-sidecar';
/** The only user name sshgw accepts; the hostname identifies the job. */
export const SSH_SIDECAR_USER = 'nosana';
/** sshgw listens on loopback inside the sidecar; only frpc can reach it. */
export const SSH_SIDECAR_PORT = 22;
export const SSH_SIDECAR_KEYS_DIR = '/nosana-ssh';
export const SSH_SIDECAR_KEYS_FILE = 'authorized_keys';
export const SSH_SIDECAR_HOST_KEY_FILE = 'host_key';
export const SSH_AUTHORIZED_KEY_OPTIONS = 'restrict,pty';

export const MAX_SSH_PUBLIC_KEYS = 10;
export const MAX_SSH_PUBLIC_KEYS_BYTES = 64 * 1024;
const MAX_SSH_PUBLIC_KEY_LINE_LENGTH = 8192;
const SSH_PUBLIC_KEY_ALGORITHMS = new Set([
  'ssh-ed25519',
  'ssh-rsa',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
]);

/** The frpc sidecar of an operation, which also runs sshgw when SSH is on. */
export function getSshSidecarName(jobId: string, opIndex: number): string {
  return `frpc-${jobId}-${opIndex}`;
}

export function getSshHostname(
  jobId: string,
  opIndex: number,
  serverAddr: string,
): string {
  return `${jobId}-${opIndex}-ssh.${serverAddr}`;
}

export function extractSshPublicKeys(jobDefinition: unknown): string[] {
  const definition = jobDefinition as Record<string, any> | undefined;
  const candidates = [
    definition?.ssh?.authorized_keys,
    definition?.ssh?.authorizedKeys,
    definition?.ssh?.public_keys,
    definition?.ssh?.publicKeys,
    definition?.ssh_public_keys,
    definition?.sshPublicKeys,
    definition?.authorized_keys,
    definition?.authorizedKeys,
    definition?.global?.ssh?.authorized_keys,
    definition?.global?.ssh?.authorizedKeys,
    definition?.global?.ssh?.public_keys,
    definition?.global?.ssh?.publicKeys,
  ];

  const keys = Array.from(
    new Set(
      candidates
        .flatMap((value) => normalizeKeys(value))
        .map((key) => key.trim())
        .filter(isValidSshPublicKey),
    ),
  );

  const totalBytes = keys.reduce((sum, key) => sum + Buffer.byteLength(key), 0);
  if (
    keys.length > MAX_SSH_PUBLIC_KEYS ||
    totalBytes > MAX_SSH_PUBLIC_KEYS_BYTES
  ) {
    return [];
  }

  return keys;
}

export function isSshPublicKey(key: string): boolean {
  return !/[\r\n]/.test(key) && isValidSshPublicKey(key.trim());
}

export function getSshKeyIdentity(key: string): string {
  return key.trim().split(/\s+/).slice(0, 2).join(' ');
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
 * Atomically replaces a running sidecar's authorized_keys. sshgw re-reads the
 * file on every attempt and enforces expiry-time itself, so no reload or timer
 * is needed.
 */
export async function replaceSshAuthorizedKeys(
  container: Container,
  keys: SshKeyGrant[],
): Promise<void> {
  const target = `${SSH_SIDECAR_KEYS_DIR}/${SSH_SIDECAR_KEYS_FILE}`;
  const stagedName = `.keys-${randomUUID()}`;
  const staged = `${SSH_SIDECAR_KEYS_DIR}/${stagedName}`;
  const content = formatAuthorizedKeys(keys);
  await container.putArchive(
    Readable.from(createSingleFileTar(stagedName, content, 0o600)),
    { path: SSH_SIDECAR_KEYS_DIR },
  );
  await execInSidecar(
    container,
    'mv -f "$1" "$2"',
    [staged, target],
    'Failed to apply SSH keys in the sidecar',
  );
}

function formatAuthorizedKeys(keys: SshKeyGrant[]): Buffer {
  const lines = keys.map(({ sshPublicKey, expiresAt }) => {
    if (!isSshPublicKey(sshPublicKey))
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

/** Runs a shell script in the sidecar and fails on a non-zero exit code. */
async function execInSidecar(
  container: Container,
  script: string,
  args: string[],
  failureMessage: string,
): Promise<void> {
  const exec = await container.exec({
    Cmd: ['sh', '-c', script, '--', ...args],
    AttachStdout: true,
    AttachStderr: true,
  });
  await consumeExecStream(await exec.start({}));
  if ((await exec.inspect()).ExitCode !== 0) throw new Error(failureMessage);
}

async function consumeExecStream(stream: NodeJS.ReadableStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.on('end', resolve);
    stream.on('error', reject);
    stream.resume();
  });
}

/**
 * The frpc proxy that publishes an operation's sshgw. It is deliberately not
 * part of any deployment load-balancer group: a shell has to land on this
 * replica.
 */
export function createSshSidecarProxy(
  jobId: string,
  opIndex: number,
  serverAddr: string,
) {
  return {
    name: `ssh-${jobId}-${opIndex}`,
    type: 'tcpmux',
    multiplexer: 'httpconnect',
    localIp: '127.0.0.1',
    localPort: SSH_SIDECAR_PORT,
    customDomain: getSshHostname(jobId, opIndex, serverAddr),
  };
}

function normalizeKeys(value: unknown): string[] {
  if (!value) return [];
  if (Array.isArray(value))
    return value.flatMap((entry) => normalizeKeys(entry));
  if (typeof value !== 'string') return [];
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isValidSshPublicKey(key: string): boolean {
  if (!key || key.length > MAX_SSH_PUBLIC_KEY_LINE_LENGTH) return false;

  const parts = key.split(/\s+/);
  if (parts.length < 2 || parts.length > 3) return false;

  const [algorithm, encodedKey] = parts;
  if (!SSH_PUBLIC_KEY_ALGORITHMS.has(algorithm)) return false;

  let decoded: Buffer;
  try {
    decoded = Buffer.from(encodedKey, 'base64');
  } catch {
    return false;
  }

  if (decoded.length === 0 || decoded.toString('base64') !== encodedKey) {
    return false;
  }

  const embeddedAlgorithm = readSshString(decoded, 0);
  if (!embeddedAlgorithm || embeddedAlgorithm.value !== algorithm) return false;

  return embeddedAlgorithm.nextOffset < decoded.length;
}

function readSshString(
  buffer: Buffer,
  offset: number,
): { value: string; nextOffset: number } | undefined {
  if (offset + 4 > buffer.length) return undefined;
  const length = buffer.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + length;
  if (length === 0 || end > buffer.length) return undefined;

  return {
    value: buffer.toString('ascii', start, end),
    nextOffset: end,
  };
}

/** Job and operation ids become file names, user names and label filters. */
export function isSafeIdentifier(value: string): boolean {
  return /^[A-Za-z0-9._:-]+$/.test(value);
}

export function createSingleFileTar(
  name: string,
  content: Buffer,
  mode: number,
): Buffer {
  return createTar([{ name, content, mode }]);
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
