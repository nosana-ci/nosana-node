import fs from 'node:fs/promises';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { safeRemoveMountTree, tryLazyUnmount } from '../../host/safeRemoveMountTree.js';
import { recordLiveAttachments } from './liveAttachmentsRecord.js';
import type { RcloneMountConfig, RcloneRcAuth } from './rcloneConfig.js';
import {
  verifySidecarMount,
  type VerifyMountPropagationFn,
} from './rcloneMountProbe.js';
import type { ActiveRcloneMount, SidecarLayout } from './rcloneSidecarLayout.js';
import { buildRcloneSidecarOptions } from './rcloneSidecarOptions.js';
import {
  enrichSidecarTimeoutError,
  isSidecarStopped,
  readSanitizedSidecarLogs,
} from './rcloneSidecarRecovery.js';
import type { S3RcloneSpec } from './rcloneVolumeSpec.js';

const MAX_SOCKET_PATH_BYTES = 103;

/**
 * Validates unix socket length, clears any stale FUSE mount at `localMntData`,
 * creates hardened directories (`0o700` for RC), and persists `rcAuth` and
 * the volume's first live attachments.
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
  const { localMntData, localRcDir, localRcSocket } = layout.mount;
  await tryLazyUnmount(localMntData);
  await fs.mkdir(localMntData, { recursive: true });
  await fs.mkdir(localRcDir, { recursive: true, mode: 0o700 });
  await fs.chmod(localRcDir, 0o700).catch(() => undefined);
  await fs.rm(localRcSocket, { force: true });
  await fs.writeFile(layout.rcAuthPath, JSON.stringify(rcAuth), { mode: 0o600 });
  await recordLiveAttachments(localRcDir, layout.mount.attachments);
}

/** Resolves container-local mount and RC directories into host paths. */
export async function resolveSidecarHostPaths(
  orchestration: ContainerOrchestrationInterface,
  layout: SidecarLayout,
): Promise<{ hostMntRoot: string; hostMntData: string; hostRcDir: string }> {
  const [hostMntRoot, hostMntData, hostRcDir] = await Promise.all([
    orchestration.resolveHostPath(layout.localMntRoot),
    orchestration.resolveHostPath(layout.mount.localMntData),
    orchestration.resolveHostPath(layout.mount.localRcDir),
  ]);
  return { hostMntRoot, hostMntData, hostRcDir };
}

/** Removes any stopped container with the same name and ensures the cache volume exists. */
export async function prepareSidecarContainerAndVolume(
  orchestration: ContainerOrchestrationInterface,
  layout: SidecarLayout,
  controller?: AbortController,
): Promise<void> {
  const { containerName, cacheVolumeName } = layout.mount;
  if (await orchestration.doesContainerExist(containerName)) {
    await orchestration.stopAndDeleteContainer(containerName);
  }
  if (!(await orchestration.hasVolume(cacheVolumeName))) {
    await orchestration.createVolume(cacheVolumeName, controller);
  }
}

/**
 * Stops/deletes the sidecar container, deletes its VFS cache volume, and, once
 * the sidecar is confirmed stopped, clears any FUSE mount it left and removes
 * its RC dir. The empty mountpoint directory stays until the job ends: op
 * containers created with a bind of it must still find it when they restart.
 */
export async function removeSidecarResources(
  orchestration: ContainerOrchestrationInterface,
  mount: Pick<ActiveRcloneMount, 'containerName' | 'cacheVolumeName' | 'localMntData' | 'localRcDir'>,
): Promise<void> {
  await orchestration
    .stopAndDeleteContainer(mount.containerName)
    .catch(() => undefined);
  await orchestration.deleteVolume(mount.cacheVolumeName).catch(() => undefined);

  const stillRunning = !(await isSidecarStopped(orchestration, mount.containerName));
  if (stillRunning) return;

  await tryLazyUnmount(mount.localMntData);
  await safeRemoveMountTree(mount.localRcDir, { allowLazyUnmount: true });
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
  const mountStub: ActiveRcloneMount = {
    ...layout.mount,
    hostDataDir: layout.mount.localMntData,
    rcAuth,
  };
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
      probeContainerName: `${layout.mount.containerName}-probe`,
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
  const { hostMntRoot, hostMntData, hostRcDir } = await resolveSidecarHostPaths(
    orchestration,
    layout,
  );
  const container = await orchestration.runContainer(
    buildRcloneSidecarOptions(spec, config, {
      jobId,
      mountId,
      containerName: layout.mount.containerName,
      cacheVolumeName: layout.mount.cacheVolumeName,
      hostMntRoot,
      hostRcDir,
      rcAuth,
      containerRuntime: orchestration.name,
      mountedAt: layout.mount.mountedAt,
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
