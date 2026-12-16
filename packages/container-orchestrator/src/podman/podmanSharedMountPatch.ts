import type { RequestInit, Response } from 'undici';

import { parseLogFrames } from '../utils/parseBuffer.js';

const PATCH_CONTAINER_NAME = 'nosana-podman-rshared-patch';
const TARGET_MOUNT_POINT = '/root/.nosana';
/** Pinned `rclone/rclone:1.68.2` multi-arch OCI index digest. */
const DEFAULT_PATCH_IMAGE =
  'rclone/rclone@sha256:74c51b8817e5431bd6d7ed27cb2a50d8ee78d77f6807b72a41ef6f898845942b';

/**
 * Runs inside the `nosana/podman` container's PID namespace (guarded by
 * `/proc/1/root/.dockerenv`) to flip `/root/.nosana` from Docker's default
 * `rprivate` bind propagation to `rshared` without restarting `podman`.
 */
export const PODMAN_RSHARED_PATCH_SCRIPT = [
  'set -eu',
  'if [ ! -e /proc/1/root/.dockerenv ]; then echo "SKIP_NOT_CONTAINERIZED"; exit 0; fi',
  `LINE=$(awk '$5 == "${TARGET_MOUNT_POINT}" { print }' /proc/1/mountinfo | tail -n 1)`,
  'if [ -z "$LINE" ]; then echo "SKIP_NO_MOUNT"; exit 0; fi',
  'case "$LINE" in *" shared:"*) echo "ALREADY_SHARED"; exit 0 ;; esac',
  `nsenter -t 1 -m -- mount --make-rshared "${TARGET_MOUNT_POINT}"`,
  'echo "PATCHED"',
].join('\n');

export type PodmanSharedMountPatchResult =
  | { status: 'skipped'; reason: string }
  | { status: 'already_shared' }
  | { status: 'patched' }
  | { status: 'failed'; reason: string };

export type PatchLogger = {
  log(message: string): void;
  warn(message: string): void;
};

export type LibPodPatchClient = {
  pullImage(image: string): Promise<void>;
  libPodAPICall(path: string, options: RequestInit): Promise<Response>;
};

export type PodmanSharedMountPatchOptions = {
  image?: string;
  logger?: PatchLogger;
};

/**
 * Temporary self-patch for existing `nosana/podman` containers started before
 * `entrypoint.sh` ran `mount --make-rshared /root/.nosana`. Safe to remove once
 * all hosts run the updated `nosana/podman` image.
 */
export async function ensurePodmanSharedMount(
  client: LibPodPatchClient,
  options: PodmanSharedMountPatchOptions = {},
): Promise<PodmanSharedMountPatchResult> {
  const logger = options.logger ?? console;
  const image = options.image ?? process.env.RCLONE_IMAGE?.trim() ?? DEFAULT_PATCH_IMAGE;

  try {
    await client.pullImage(image);
    return await runPatchContainer(client, image, logger);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(`Podman ${TARGET_MOUNT_POINT} rshared self-patch failed: ${reason}`);
    return { status: 'failed', reason };
  }
}

async function runPatchContainer(
  client: LibPodPatchClient,
  image: string,
  logger: PatchLogger,
): Promise<PodmanSharedMountPatchResult> {
  await removePatchContainer(client, PATCH_CONTAINER_NAME);

  const createRes = await client.libPodAPICall('/containers/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildPatchContainerSpec(image)),
  });
  if (createRes.status !== 201) {
    throw new Error(`create failed (${createRes.status}): ${await readResponseText(createRes)}`);
  }

  const { Id } = (await createRes.json()) as { Id: string };
  try {
    const startRes = await client.libPodAPICall(`/containers/${Id}/start`, { method: 'POST' });
    if (startRes.status !== 204) {
      throw new Error(`start failed (${startRes.status}): ${await readResponseText(startRes)}`);
    }

    const waitRes = await client.libPodAPICall(`/containers/${Id}/wait`, { method: 'POST' });
    const exitCode = Number((await readResponseText(waitRes)).trim());
    const logs = await readPatchLogs(client, Id);
    if (exitCode !== 0) {
      throw new Error(`patch exited with code ${exitCode}: ${logs || 'no output'}`);
    }

    return classifyPatchOutput(logs, logger);
  } finally {
    await removePatchContainer(client, Id);
  }
}

function buildPatchContainerSpec(image: string): Record<string, unknown> {
  return {
    name: PATCH_CONTAINER_NAME,
    image,
    entrypoint: ['sh', '-c'],
    command: [PODMAN_RSHARED_PATCH_SCRIPT],
    pidns: { nsmode: 'host' },
    // nosana/podman sets cgroups="disabled" in containers.conf, which rejects
    // pidns=host unless cgroups_mode is explicitly overridden to "enabled".
    cgroups_mode: 'enabled',
    cap_drop: ['ALL'],
    cap_add: ['SYS_ADMIN', 'SYS_PTRACE', 'SYS_CHROOT'],
    selinux_opts: ['disable'],
    apparmor_profile: 'unconfined',
    seccomp_profile_path: 'unconfined',
    netns: { nsmode: 'none' },
    read_only_filesystem: true,
  };
}

function classifyPatchOutput(logs: string, logger: PatchLogger): PodmanSharedMountPatchResult {
  if (logs.includes('PATCHED')) {
    logger.log(`Marked ${TARGET_MOUNT_POINT} as rshared in Podman container.`);
    return { status: 'patched' };
  }
  if (logs.includes('ALREADY_SHARED')) {
    return { status: 'already_shared' };
  }
  if (logs.includes('SKIP_NOT_CONTAINERIZED')) {
    return { status: 'skipped', reason: 'not-containerized' };
  }
  return { status: 'skipped', reason: 'no-mount' };
}

async function readPatchLogs(client: LibPodPatchClient, containerId: string): Promise<string> {
  const res = await client.libPodAPICall(
    `/containers/${containerId}/logs?stdout=true&stderr=true`,
    { method: 'GET' },
  );
  const buffer = Buffer.from(await res.arrayBuffer());
  const { logs, rest } = parseLogFrames(buffer);
  return logs.length > 0
    ? logs.map((entry) => entry.log).join('').trim()
    : rest.toString('utf8').trim();
}

async function removePatchContainer(client: LibPodPatchClient, ref: string): Promise<void> {
  await client
    .libPodAPICall(`/containers/${ref}?force=true`, { method: 'DELETE' })
    .catch(() => undefined);
}

async function readResponseText(res: Response): Promise<string> {
  return await res.text().catch(() => '');
}
