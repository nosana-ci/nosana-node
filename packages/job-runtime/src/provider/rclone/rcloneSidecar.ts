import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describeError } from '@nosana/common';
import {
  JOB_LABEL,
  SERVICE_LABEL,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import { safeRemoveMountTree, tryLazyUnmount } from '../../host/safeRemoveMountTree.js';
import {
  RC_AUTH_FILE_NAME,
  RCLONE_CACHE_VOLUME_PREFIX,
  RCLONE_MOUNT_ID_LABEL,
  RCLONE_MOUNT_SERVICE,
  RCLONE_VOLUME_NAME_LABEL,
  type RcloneMountConfig,
  type RcloneRcAuth,
} from './rcloneConfig.js';
import { extractRcloneLogErrors } from './rcloneErrors.js';
import {
  decodeContainerLogs,
  verifySidecarMount,
  type VerifyMountPropagationFn,
} from './rcloneMountProbe.js';
import { postRcloneRc, type VfsStatsResponse } from './rcloneRcClient.js';
import { buildRcloneSidecarOptions, RC_SOCKET_NAME } from './rcloneSidecarOptions.js';
import type { S3RcloneSpec } from './rcloneVolumeSpec.js';

const MAX_SOCKET_PATH_BYTES = 103;
const LOG_TAIL_LINES = 250;

export type ActiveRcloneMount = {
  mountId: string;
  volumeName: string;
  containerName: string;
  cacheVolumeName: string;
  hostDataDir: string;
  localBaseDir: string;
  localMntData: string;
  localRcSocket: string;
  rcAuth?: RcloneRcAuth;
  secrets: readonly string[];
};

export type SidecarLayout = {
  containerName: string;
  cacheVolumeName: string;
  localMntRoot: string;
  localMntData: string;
  localRcDir: string;
  rcAuthPath: string;
  mount: Omit<ActiveRcloneMount, 'hostDataDir'>;
};

/** Generates per-mount random Basic Auth credentials for rclone's RC unix socket. */
export function createRcAuth(): RcloneRcAuth {
  return {
    user: 'nosana',
    pass: crypto.randomBytes(24).toString('base64url'),
  };
}

/** Computes deterministic container, volume, and host directory paths for a mount. */
export function buildSidecarLayout(
  jobId: string,
  hostDir: string,
  mountId: string,
  volumeName: string,
  secrets: readonly string[],
): SidecarLayout {
  const containerName = `rclone-${jobId}-${mountId}`;
  const cacheVolumeName = `${RCLONE_CACHE_VOLUME_PREFIX}${jobId}-${mountId}`;
  const localBaseDir = path.join(hostDir, 'rclone', mountId);
  const localMntRoot = path.join(localBaseDir, 'mnt');
  const localMntData = path.join(localMntRoot, 'data');
  const localRcDir = path.join(localBaseDir, 'rc');
  const localRcSocket = path.join(localRcDir, RC_SOCKET_NAME);
  const rcAuthPath = path.join(localRcDir, RC_AUTH_FILE_NAME);
  return {
    containerName,
    cacheVolumeName,
    localMntRoot,
    localMntData,
    localRcDir,
    rcAuthPath,
    mount: {
      mountId,
      volumeName,
      containerName,
      cacheVolumeName,
      localBaseDir,
      localMntData,
      localRcSocket,
      secrets,
    },
  };
}

/**
 * Validates unix socket length, clears any stale FUSE mount at `localMntData`,
 * creates hardened directories (`0o700` for RC), and persists `rcAuth`.
 */
export async function prepareSidecarFilesystem(
  layout: SidecarLayout,
  rcAuth: RcloneRcAuth,
): Promise<void> {
  const socketBytes = Buffer.byteLength(layout.mount.localRcSocket);
  if (socketBytes > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `rclone RC socket path (${socketBytes} bytes) exceeds unix socket limit of ${MAX_SOCKET_PATH_BYTES} bytes`,
    );
  }
  await tryLazyUnmount(layout.localMntData);
  await fs.mkdir(layout.localMntData, { recursive: true });
  await fs.mkdir(layout.localRcDir, { recursive: true, mode: 0o700 });
  await fs.chmod(layout.localRcDir, 0o700).catch(() => undefined);
  await fs.rm(layout.mount.localRcSocket, { force: true });
  await fs.writeFile(layout.rcAuthPath, JSON.stringify(rcAuth), { mode: 0o600 });
}

/** Reads persisted per-mount RC auth credentials (used when adopting or recovering a sidecar). */
export async function readPersistedRcAuth(rcAuthPath: string): Promise<RcloneRcAuth | undefined> {
  try {
    const raw = await fs.readFile(rcAuthPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RcloneRcAuth>;
    if (typeof parsed.user === 'string' && typeof parsed.pass === 'string') {
      return { user: parsed.user, pass: parsed.pass };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Resolves container-local mount and RC directories into host paths for Docker/Podman bind mounts. */
export async function resolveSidecarHostPaths(
  orchestration: ContainerOrchestrationInterface,
  layout: SidecarLayout,
): Promise<{ hostMntRoot: string; hostMntData: string; hostRcDir: string }> {
  const [hostMntRoot, hostMntData, hostRcDir] = await Promise.all([
    orchestration.resolveHostPath(layout.localMntRoot),
    orchestration.resolveHostPath(layout.localMntData),
    orchestration.resolveHostPath(layout.localRcDir),
  ]);
  return { hostMntRoot, hostMntData, hostRcDir };
}

/** Removes any stopped container with the same name and ensures the cache volume exists. */
export async function prepareSidecarContainerAndVolume(
  orchestration: ContainerOrchestrationInterface,
  layout: SidecarLayout,
  controller?: AbortController,
): Promise<void> {
  if (await orchestration.doesContainerExist(layout.containerName)) {
    await orchestration.stopAndDeleteContainer(layout.containerName);
  }
  if (!(await orchestration.hasVolume(layout.cacheVolumeName))) {
    await orchestration.createVolume(layout.cacheVolumeName, controller);
  }
}

/** Returns true when the sidecar container is exited, dead, created, or gone. */
export async function isSidecarStopped(
  orchestration: ContainerOrchestrationInterface,
  containerRef: string,
): Promise<boolean> {
  const container = orchestration.getContainer(containerRef);
  if (typeof container?.inspect === 'function') {
    try {
      const info = await container.inspect();
      if (info?.State && typeof info.State.Running === 'boolean') {
        return !info.State.Running;
      }
    } catch {
      return true;
    }
  }
  return orchestration.isContainerExited(containerRef).catch(() => true);
}

/** Checks whether the sidecar container is still running and answering `/vfs/stats`. */
export async function isSidecarHealthy(
  orchestration: ContainerOrchestrationInterface,
  mount: Pick<ActiveRcloneMount, 'containerName' | 'localRcSocket' | 'rcAuth'>,
): Promise<boolean> {
  if (await isSidecarStopped(orchestration, mount.containerName)) return false;
  return postRcloneRc<VfsStatsResponse>(mount.localRcSocket, '/vfs/stats', {}, { auth: mount.rcAuth })
    .then(() => true)
    .catch(() => false);
}

/** Adopts an already-running healthy sidecar left by an earlier job-runtime process. */
export async function tryAdoptRunningSidecar(
  orchestration: ContainerOrchestrationInterface,
  layout: SidecarLayout,
): Promise<ActiveRcloneMount | undefined> {
  const exists = await orchestration
    .doesContainerExist(layout.containerName)
    .catch(() => false);
  if (!exists) return undefined;

  const hostDataDir = await orchestration
    .resolveHostPath(layout.localMntData)
    .catch(() => undefined);
  if (!hostDataDir) return undefined;

  const rcAuth = await readPersistedRcAuth(layout.rcAuthPath);
  const secrets = rcAuth ? [...layout.mount.secrets, rcAuth.pass] : layout.mount.secrets;
  const candidate: ActiveRcloneMount = { ...layout.mount, hostDataDir, rcAuth, secrets };
  return (await isSidecarHealthy(orchestration, candidate)) ? candidate : undefined;
}

/**
 * Stops/deletes the sidecar container, deletes its VFS cache volume, and removes
 * `localBaseDir` ONLY after confirming the sidecar is stopped and no FUSE mount
 * remains active (preventing recursive deletion of remote S3 objects).
 */
export async function removeSidecarResources(
  orchestration: ContainerOrchestrationInterface,
  mount: Pick<ActiveRcloneMount, 'containerName' | 'cacheVolumeName' | 'localBaseDir'>,
): Promise<void> {
  await orchestration
    .stopAndDeleteContainer(mount.containerName)
    .catch(() => undefined);
  await orchestration.deleteVolume(mount.cacheVolumeName).catch(() => undefined);

  const stillRunning = !(await isSidecarStopped(orchestration, mount.containerName));
  if (stillRunning) return;

  await safeRemoveMountTree(mount.localBaseDir, { allowLazyUnmount: true });
}

/** Finds running rclone sidecars for this job not tracked in memory (e.g. after restart). */
export async function discoverUntrackedSidecars(
  orchestration: ContainerOrchestrationInterface,
  jobId: string,
  hostDir: string,
  trackedIds: ReadonlySet<string>,
  knownSecrets: readonly string[] = [],
): Promise<ActiveRcloneMount[]> {
  if (typeof orchestration.listContainersByLabels !== 'function') return [];
  const running = await orchestration
    .listContainersByLabels(
      [`${JOB_LABEL}=${jobId}`, `${SERVICE_LABEL}=${RCLONE_MOUNT_SERVICE}`],
      { all: false },
    )
    .catch(() => []);

  const recovered: ActiveRcloneMount[] = [];
  for (const info of running) {
    const mountId = info.Labels?.[RCLONE_MOUNT_ID_LABEL];
    if (!mountId || trackedIds.has(mountId)) continue;
    const volumeName = info.Labels?.[RCLONE_VOLUME_NAME_LABEL] ?? mountId;
    const layout = buildSidecarLayout(jobId, hostDir, mountId, volumeName, knownSecrets);
    const rcAuth = await readPersistedRcAuth(layout.rcAuthPath);
    const secrets = rcAuth ? [...knownSecrets, rcAuth.pass] : knownSecrets;
    recovered.push({ ...layout.mount, hostDataDir: layout.localMntData, rcAuth, secrets });
  }
  return recovered;
}

/** Stops and deletes any remaining rclone sidecar containers labeled for this job. */
export async function sweepOrphanedSidecars(
  orchestration: ContainerOrchestrationInterface,
  jobId: string,
): Promise<void> {
  const containers = await orchestration
    .getContainersByLabels(
      [`${JOB_LABEL}=${jobId}`, `${SERVICE_LABEL}=${RCLONE_MOUNT_SERVICE}`],
      { all: true },
    )
    .catch(() => []);
  await Promise.allSettled(
    containers.map((container) => orchestration.stopAndDeleteContainer(container.id)),
  );
}

/** Reads recent container logs, extracts structured error lines, and redacts secrets. */
export async function readSanitizedSidecarLogs(
  orchestration: ContainerOrchestrationInterface,
  containerRef: string,
  secrets: readonly string[],
): Promise<string> {
  try {
    const container = orchestration.getContainer(containerRef);
    const buffer = await container.logs({ stdout: true, stderr: true, tail: LOG_TAIL_LINES });
    return extractRcloneLogErrors(decodeContainerLogs(buffer), secrets);
  } catch {
    return '';
  }
}

/** Appends sanitized sidecar log detail when mount readiness times out while rclone is still retrying. */
export async function enrichSidecarTimeoutError(
  orchestration: ContainerOrchestrationInterface,
  containerId: string,
  secrets: readonly string[],
  error: unknown,
): Promise<unknown> {
  const message = describeError(error);
  if (!/Timed out waiting for rclone mount/i.test(message)) return error;
  const tail = await readSanitizedSidecarLogs(orchestration, containerId, secrets);
  return tail ? new Error(`${message}: ${tail}`) : error;
}

export type LaunchSidecarParams = {
  orchestration: ContainerOrchestrationInterface;
  jobId: string;
  mountId: string;
  spec: S3RcloneSpec;
  config: RcloneMountConfig;
  layout: SidecarLayout;
  rcAuth: RcloneRcAuth;
  readyTimeoutMs: number;
  controller: AbortController;
  verifyMountPropagation?: VerifyMountPropagationFn;
};

/** Prepares, starts, waits for readiness, and probes a single rclone sidecar attempt. */
export async function launchAndVerifySidecar(
  params: LaunchSidecarParams,
): Promise<ActiveRcloneMount> {
  const { orchestration, spec, config, layout, rcAuth, readyTimeoutMs, controller } = params;
  const mountStub: ActiveRcloneMount = { ...layout.mount, hostDataDir: layout.localMntData, rcAuth };
  let containerId: string | undefined;
  try {
    const started = await startSidecarContainer(params);
    containerId = started.containerId;
    mountStub.hostDataDir = started.hostMntData;
    await verifySidecarMount({
      orchestration,
      image: config.image,
      remotePath: spec.remotePath,
      localRcSocket: layout.mount.localRcSocket,
      hostMntData: started.hostMntData,
      probeContainerName: `${layout.containerName}-probe`,
      rcAuth,
      readyTimeoutMs,
      controller,
      assertAlive: () => assertSidecarRunning(orchestration, started.containerId, layout.mount.secrets),
      verifyMountPropagation: params.verifyMountPropagation,
    });
    return mountStub;
  } catch (error) {
    const enriched = containerId
      ? await enrichSidecarTimeoutError(orchestration, containerId, layout.mount.secrets, error)
      : error;
    await removeSidecarResources(orchestration, mountStub);
    throw enriched;
  }
}

async function startSidecarContainer(
  params: LaunchSidecarParams,
): Promise<{ containerId: string; hostMntData: string }> {
  const { orchestration, jobId, mountId, spec, config, layout, rcAuth, controller } = params;
  await prepareSidecarFilesystem(layout, rcAuth);
  await prepareSidecarContainerAndVolume(orchestration, layout, controller);
  const { hostMntRoot, hostMntData, hostRcDir } = await resolveSidecarHostPaths(orchestration, layout);
  const container = await orchestration.runContainer(
    buildRcloneSidecarOptions(spec, config, {
      jobId,
      mountId,
      containerName: layout.containerName,
      cacheVolumeName: layout.cacheVolumeName,
      hostMntRoot,
      hostRcDir,
      rcAuth,
      containerRuntime: orchestration.name,
    }),
  );
  return { containerId: container.id, hostMntData };
}

async function assertSidecarRunning(
  orchestration: ContainerOrchestrationInterface,
  containerId: string,
  secrets: readonly string[],
): Promise<void> {
  if (!(await isSidecarStopped(orchestration, containerId))) return;
  const tail = await readSanitizedSidecarLogs(orchestration, containerId, secrets);
  throw new Error(
    tail
      ? `rclone sidecar exited before becoming ready: ${tail}`
      : 'rclone sidecar exited before becoming ready',
  );
}
