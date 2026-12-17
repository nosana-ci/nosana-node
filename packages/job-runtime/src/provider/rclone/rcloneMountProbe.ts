import fs from 'node:fs/promises';
import type { ContainerCreateOptions } from 'dockerode';
import {
  parseLogFrames,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import { abortError, sleep } from '../../utils/abort.js';
import type { RcloneRcAuth } from './rcloneConfig.js';
import { probeRcloneRemote, waitForRcloneReady } from './rcloneRcClient.js';

const PROBE_TARGET = '/mnt/check';
const PROBE_PIDS_LIMIT = 32;
const BINDINGS_POLL_INTERVAL_MS = 100;

/**
 * Extracts the filesystem type (the field immediately following `-`) for the
 * bind-mounted probe path from Linux `/proc/self/mountinfo`.
 */
export const MOUNT_FS_TYPE_SCRIPT =
  `awk '$5 == "${PROBE_TARGET}" { for (i = 7; i <= NF; i++) if ($i == "-") { print $(i + 1); exit } }' /proc/self/mountinfo`;

export type VerifyMountPropagationParams = {
  orchestration: ContainerOrchestrationInterface;
  image: string;
  hostMntData: string;
  containerName: string;
  controller?: AbortController;
};

export type VerifyMountPropagationFn = (params: VerifyMountPropagationParams) => Promise<void>;

/** Builds creation options for the read-only FUSE propagation probe container. */
export function buildMountProbeOptions(
  image: string,
  hostMntData: string,
  containerName: string,
): ContainerCreateOptions {
  return {
    name: containerName,
    Image: image,
    Entrypoint: ['sh', '-c'],
    Cmd: [MOUNT_FS_TYPE_SCRIPT],
    HostConfig: {
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      PidsLimit: PROBE_PIDS_LIMIT,
      CapDrop: ['ALL'],
      Mounts: [
        {
          Type: 'bind',
          Source: hostMntData,
          Target: PROBE_TARGET,
          ReadOnly: true,
        },
      ],
    },
  };
}

/** Returns true when a Linux mountinfo filesystem type is FUSE (e.g. `fuse.rclone`). */
export function isFuseMountFsType(fsType: string): boolean {
  return /^fuse(\.|$)/i.test(fsType.trim());
}

/**
 * Verifies that the rclone sidecar's FUSE mount actually propagated into the
 * container runtime's host mount namespace by bind-mounting `hostMntData` into
 * a short-lived read-only sibling container and checking its filesystem type.
 *
 * Without this check, Podman silently accepts `Propagation: 'rshared'` on a
 * private parent mount, causing workload containers to write to local disk
 * instead of FUSE and losing all data on teardown.
 */
export async function verifyRcloneMountPropagated(
  params: VerifyMountPropagationParams,
): Promise<void> {
  const { orchestration, image, hostMntData, containerName, controller } = params;

  if (await orchestration.doesContainerExist(containerName).catch(() => false)) {
    await orchestration.stopAndDeleteContainer(containerName).catch(() => undefined);
  }

  const container = await orchestration.runContainer(
    buildMountProbeOptions(image, hostMntData, containerName),
    controller,
  );

  try {
    await container.wait();
    const buffer = await container.logs({ stdout: true, stderr: true });
    const fsType = decodeContainerLogs(buffer).split(/\r?\n/).pop()?.trim() ?? '';
    if (!isFuseMountFsType(fsType)) {
      throw new Error(
        `rclone FUSE mount did not propagate to host path "${hostMntData}" (found filesystem "${fsType || 'unknown'}"); parent mount is not a shared mount`,
      );
    }
  } finally {
    await orchestration.stopAndDeleteContainer(container.id).catch(() => undefined);
  }
}

export type VerifySidecarMountParams = {
  orchestration: ContainerOrchestrationInterface;
  image: string;
  remotePath: string;
  localRcSocket: string;
  hostMntData: string;
  probeContainerName: string;
  rcAuth: RcloneRcAuth;
  readyTimeoutMs: number;
  controller: AbortController;
  assertAlive: () => Promise<void>;
  verifyMountPropagation?: VerifyMountPropagationFn;
  bindingsReadyPath?: string;
};

/** Waits for rclone RC readiness, probes remote S3 access, and confirms host FUSE propagation. */
export async function verifySidecarMount(params: VerifySidecarMountParams): Promise<void> {
  const verifyPropagation = params.verifyMountPropagation ?? verifyRcloneMountPropagated;
  await waitForRcloneReady(params.localRcSocket, {
    timeoutMs: params.readyTimeoutMs,
    auth: params.rcAuth,
    signal: params.controller.signal,
    assertAlive: params.assertAlive,
  });
  await probeRcloneRemote(params.localRcSocket, params.remotePath, {
    auth: params.rcAuth,
    signal: params.controller.signal,
  });
  if (params.bindingsReadyPath) {
    await waitForBindingsReady(params.bindingsReadyPath, {
      timeoutMs: params.readyTimeoutMs,
      signal: params.controller.signal,
      assertAlive: params.assertAlive,
    });
  }
  await verifyPropagation({
    orchestration: params.orchestration,
    image: params.image,
    hostMntData: params.hostMntData,
    containerName: params.probeContainerName,
    controller: params.controller,
  });
}

async function waitForBindingsReady(
  readyPath: string,
  options: { timeoutMs: number; signal: AbortSignal; assertAlive: () => Promise<void> },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    if (options.signal.aborted) throw abortError(options.signal);
    const exists = await fs.access(readyPath).then(() => true, () => false);
    if (exists) return;
    await options.assertAlive();
    await sleep(BINDINGS_POLL_INTERVAL_MS, options.signal);
  }
  throw new Error('Timed out waiting for rclone mount per-op bind mounts to become ready');
}

/** Decodes Docker/Podman multiplexed log frames into plain UTF-8 text. */
export function decodeContainerLogs(buffer: Buffer): string {
  const { logs, rest } = parseLogFrames(buffer);
  if (logs.length > 0) {
    return logs.map((entry) => entry.log).join('').trim();
  }
  return rest.toString('utf8').trim();
}
