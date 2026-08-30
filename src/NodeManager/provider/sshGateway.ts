import { Readable } from "stream";
import { randomUUID } from "crypto";
import type { SshKeyGrant } from "./SshAccessManager.js";
import type { Container } from "dockerode";

export const SSH_JOB_LABEL = "com.nosana.job";
export const SSH_OP_LABEL = "com.nosana.op";
export const SSH_OP_INDEX_LABEL = "com.nosana.opIndex";
export const SSH_GATEWAY_CONTAINER_NAME = "nosana-ssh-gateway";
export const SSH_GATEWAY_MOUNT_PATH = "/nosana-ssh";
export const SSH_GATEWAY_KEYS_DIR = `${SSH_GATEWAY_MOUNT_PATH}/keys`;
export const SSH_GATEWAY_GRANTS_DIR = `${SSH_GATEWAY_MOUNT_PATH}/grants`;
export const SSH_GATEWAY_HOST_KEYS_DIR = `${SSH_GATEWAY_MOUNT_PATH}/host-keys`;
export const SSH_GATEWAY_PORT = 22;
export const SSH_AUTHORIZED_KEY_OPTIONS = "restrict,pty";

const MAX_SSH_PUBLIC_KEYS = 10;
const MAX_SSH_PUBLIC_KEY_LINE_LENGTH = 8192;
const MAX_SSH_PUBLIC_KEYS_BYTES = 64 * 1024;
const SSH_PUBLIC_KEY_ALGORITHMS = new Set([
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
]);

export function getSshUserForJob(jobId: string): string {
  assertSafeJobId(jobId);
  return `nosana-${jobId}`;
}

export function getAuthorizedKeysFileName(jobId: string): string {
  return `${getSshUserForJob(jobId)}.authorized_keys`;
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
        .filter(isValidSshPublicKey)
    )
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
  return isValidSshPublicKey(key.trim());
}

/**
 * Pushes a per-job authorized_keys file straight into the ssh gateway
 * container filesystem over the runtime socket (the same channel the node
 * already uses to manage containers). This avoids bind mounts and removes any
 * need for the node to know about host filesystem paths.
 */
export async function pushSshAuthorizedKeys(
  container: Container,
  jobId: string,
  keys: string[]
): Promise<void> {
  if (keys.length === 0) return;

  const fileName = getAuthorizedKeysFileName(jobId);
  const content = Buffer.from(
    `${keys.map(formatAuthorizedKey).join("\n")}\n`,
    "utf8"
  );
  const tar = createSingleFileTar(fileName, content, 0o600);

  await container.putArchive(Readable.from(tar), {
    path: SSH_GATEWAY_KEYS_DIR,
  });
}

export function getSshKeyIdentity(key: string): string {
  return key.trim().split(/\s+/).slice(0, 2).join(" ");
}

/** Atomically replaces all grants; OpenSSH enforces expiry without a timer. */
export async function replaceSshAuthorizedKeys(
  container: Container,
  jobId: string,
  keys: SshKeyGrant[]
): Promise<void> {
  const target = `${SSH_GATEWAY_KEYS_DIR}/${getAuthorizedKeysFileName(jobId)}`;
  const stagedName = `.keys-${randomUUID()}`;
  const staged = `${SSH_GATEWAY_KEYS_DIR}/${stagedName}`;
  const lines = keys.map(({ sshPublicKey, expiresAt }) => {
    if (!isSshPublicKey(sshPublicKey) || /[\r\n]/.test(sshPublicKey))
      throw new Error("Invalid SSH public key");
    const expiry =
      expiresAt === undefined
        ? ""
        : `,expiry-time="${new Date(expiresAt)
            .toISOString()
            .slice(0, 19)
            .replace(/[-:T]/g, "")}Z"`;
    return `${SSH_AUTHORIZED_KEY_OPTIONS}${expiry} ${sshPublicKey}`;
  });
  const content = Buffer.from(
    lines.length ? `${lines.join("\n")}\n` : "",
    "utf8"
  );
  await container.putArchive(
    Readable.from(createSingleFileTar(stagedName, content, 0o600)),
    { path: SSH_GATEWAY_KEYS_DIR }
  );
  const exec = await container.exec({
    Cmd: [
      "sh",
      "-c",
      'set -e; mv -f "$1" "$2"; rm -rf "$3"',
      "--",
      staged,
      target,
      `${SSH_GATEWAY_GRANTS_DIR}/${getSshUserForJob(jobId)}`,
    ],
    AttachStdout: true,
    AttachStderr: true,
  });
  await consumeExecStream(await exec.start({}));
  const result = await exec.inspect();
  if (result.ExitCode !== 0)
    throw new Error("Failed to apply SSH keys in the gateway");
}

/**
 * Removes a per-job authorized_keys file from the gateway container.
 */
export async function removeSshAuthorizedKeys(
  container: Container,
  jobId: string
): Promise<void> {
  const user = getSshUserForJob(jobId);
  const keysTarget = `${SSH_GATEWAY_KEYS_DIR}/${getAuthorizedKeysFileName(
    jobId
  )}`;
  const grantsTarget = `${SSH_GATEWAY_GRANTS_DIR}/${user}`;

  const exec = await container.exec({
    Cmd: [
      "sh",
      "-c",
      'set -e; rm -f "$1"; rm -rf "$2"; pkill -KILL -u "$3" 2>/dev/null || true',
      "--",
      keysTarget,
      grantsTarget,
      user,
    ],
    AttachStdout: true,
    AttachStderr: true,
  });

  await consumeExecStream(await exec.start({}));
  if ((await exec.inspect()).ExitCode !== 0)
    throw new Error("Failed to clean up SSH access");
}

async function consumeExecStream(stream: NodeJS.ReadableStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.on("end", resolve);
    stream.on("error", reject);
    stream.resume();
  });
}

export function createSshGatewayProxy(nodeId: string, serverAddr: string) {
  return {
    name: `ssh-gateway-${nodeId}`,
    type: "tcpmux",
    multiplexer: "httpconnect",
    localIp: SSH_GATEWAY_CONTAINER_NAME,
    localPort: SSH_GATEWAY_PORT,
    customDomain: `${nodeId}-ssh.${serverAddr}`,
  };
}

function normalizeKeys(value: unknown): string[] {
  if (!value) return [];
  if (Array.isArray(value))
    return value.flatMap((entry) => normalizeKeys(entry));
  if (typeof value !== "string") return [];
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function formatAuthorizedKey(key: string): string {
  return `${SSH_AUTHORIZED_KEY_OPTIONS} ${key}`;
}

function isValidSshPublicKey(key: string): boolean {
  if (!key || key.length > MAX_SSH_PUBLIC_KEY_LINE_LENGTH) return false;

  const parts = key.split(/\s+/);
  if (parts.length < 2 || parts.length > 3) return false;

  const [algorithm, encodedKey, comment] = parts;
  if (!SSH_PUBLIC_KEY_ALGORITHMS.has(algorithm)) return false;
  if (comment && /[\r\n]/.test(comment)) return false;

  let decoded: Buffer;
  try {
    decoded = Buffer.from(encodedKey, "base64");
  } catch {
    return false;
  }

  if (decoded.length === 0 || decoded.toString("base64") !== encodedKey) {
    return false;
  }

  const embeddedAlgorithm = readSshString(decoded, 0);
  if (!embeddedAlgorithm || embeddedAlgorithm.value !== algorithm) return false;

  return embeddedAlgorithm.nextOffset < decoded.length;
}

function readSshString(
  buffer: Buffer,
  offset: number
): { value: string; nextOffset: number } | undefined {
  if (offset + 4 > buffer.length) return undefined;
  const length = buffer.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + length;
  if (length === 0 || end > buffer.length) return undefined;

  return {
    value: buffer.toString("ascii", start, end),
    nextOffset: end,
  };
}

function assertSafeJobId(jobId: string): void {
  if (!/^[A-Za-z0-9._:-]+$/.test(jobId)) {
    throw new Error(`Invalid job id for SSH access: ${jobId}`);
  }
}

/**
 * Builds an in-memory POSIX ustar archive containing a single regular file.
 * Used to ship small authorized_keys files into the gateway container via the
 * runtime's putArchive endpoint without pulling in a tar dependency.
 */
export function createSingleFileTar(
  name: string,
  content: Buffer,
  mode: number
): Buffer {
  const header = Buffer.alloc(512, 0);

  const writeOctal = (value: number, offset: number, length: number) => {
    // length includes the trailing NUL terminator.
    const str = value.toString(8).padStart(length - 1, "0");
    header.write(`${str}\0`, offset, length, "ascii");
  };

  header.write(name, 0, 100, "utf8"); // name
  writeOctal(mode & 0o7777, 100, 8); // mode
  writeOctal(0, 108, 8); // uid
  writeOctal(0, 116, 8); // gid
  writeOctal(content.length, 124, 12); // size
  writeOctal(Math.floor(Date.now() / 1000), 136, 12); // mtime
  header.write("        ", 148, 8, "ascii"); // checksum placeholder (8 spaces)
  header.write("0", 156, 1, "ascii"); // typeflag: normal file
  header.write("ustar", 257, 5, "ascii"); // magic
  header.write("00", 263, 2, "ascii"); // version

  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  // 6 octal digits, NUL, space.
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");

  const paddedContentLength = Math.ceil(content.length / 512) * 512;
  const body = Buffer.alloc(paddedContentLength, 0);
  content.copy(body);

  // Two zero-filled 512-byte blocks mark the end of the archive.
  const trailer = Buffer.alloc(1024, 0);

  return Buffer.concat([header, body, trailer]);
}
