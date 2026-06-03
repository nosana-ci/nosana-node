import { mkdir, rm, chmod, writeFile } from "fs/promises";
import os from "os";
import path from "path";

export const SSH_JOB_LABEL = "com.nosana.job";
export const SSH_OP_LABEL = "com.nosana.op";
export const SSH_OP_INDEX_LABEL = "com.nosana.opIndex";
export const SSH_GATEWAY_CONTAINER_NAME = "nosana-ssh-gateway";
export const SSH_GATEWAY_MOUNT_PATH = "/nosana-ssh";
export const SSH_GATEWAY_PORT = 22;

const SSH_PUBLIC_KEY_PREFIXES = [
  "ssh-rsa",
  "ssh-ed25519",
  "ecdsa-sha2-",
  "sk-ssh-",
  "sk-ecdsa-",
];

export function getSshUserForJob(jobId: string): string {
  assertSafeJobId(jobId);
  return `nosana-${jobId}`;
}

export function getAuthorizedKeysPath(keysDir: string, jobId: string): string {
  return path.join(
    keysDir,
    "keys",
    `${getSshUserForJob(jobId)}.authorized_keys`
  );
}

export function resolveHomePath(filePath: string): string {
  if (filePath.startsWith("~")) {
    return filePath.replace("~", os.homedir());
  }

  return filePath;
}

export function getSshKeysDirFromConfigPath(configPath: string): string {
  return path.join(resolveHomePath(configPath), "ssh");
}

export function getSshGatewayKeyPaths(
  configPath: string,
  configuredKeysDir = "",
  hostConfigPath = process.env.NOSANA_HOST_CONFIG_PATH
): { keysDir: string; hostKeysDir: string } {
  if (configuredKeysDir) {
    const keysDir = resolveHomePath(configuredKeysDir);
    return {
      keysDir,
      hostKeysDir: keysDir,
    };
  }

  return {
    keysDir: getSshKeysDirFromConfigPath(configPath),
    hostKeysDir: getSshKeysDirFromConfigPath(hostConfigPath || configPath),
  };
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

  return Array.from(
    new Set(
      candidates
        .flatMap((value) => normalizeKeys(value))
        .map((key) => key.trim())
        .filter((key) =>
          SSH_PUBLIC_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
        )
    )
  );
}

export async function writeSshAuthorizedKeys(
  keysDir: string,
  jobId: string,
  keys: string[]
): Promise<string | undefined> {
  if (keys.length === 0) return undefined;

  await ensureSshKeysDirectory(keysDir);
  const keysPath = getAuthorizedKeysPath(keysDir, jobId);
  await writeFile(keysPath, `${keys.join("\n")}\n`, { mode: 0o600 });
  await chmod(path.dirname(keysPath), 0o700).catch(() => undefined);
  await chmod(keysPath, 0o600).catch(() => undefined);
  return keysPath;
}

export async function ensureSshKeysDirectory(keysDir: string): Promise<void> {
  await mkdir(path.join(keysDir, "keys"), { recursive: true, mode: 0o700 });
  await chmod(keysDir, 0o700).catch(() => undefined);
  await chmod(path.join(keysDir, "keys"), 0o700).catch(() => undefined);
}

export async function removeSshAuthorizedKeys(
  keysDir: string,
  jobId: string
): Promise<void> {
  await rm(getAuthorizedKeysPath(keysDir, jobId), { force: true });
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

function assertSafeJobId(jobId: string): void {
  if (!/^[A-Za-z0-9._:-]+$/.test(jobId)) {
    throw new Error(`Invalid job id for SSH access: ${jobId}`);
  }
}
