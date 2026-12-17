import fs from 'node:fs/promises';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import { safeRemoveMountTree, tryLazyUnmount } from '../../host/safeRemoveMountTree.js';
import type {
  RcloneMountConfig,
  RcloneRcAuth,
  VolumeMountSource,
} from './rcloneConfig.js';
import {
  verifySidecarMount,
  type VerifyMountPropagationFn,
} from './rcloneMountProbe.js';
import { pruneEmptyTargetParents } from './rcloneOpTargets.js';
import type { ActiveRcloneMount, SidecarLayout } from './rcloneSidecarLayout.js';
import {
  buildRcloneSidecarOptions,
  type SidecarHostOpRoot,
} from './rcloneSidecarOptions.js';
import {
  enrichSidecarTimeoutError,
  isSidecarStopped,
  readSanitizedSidecarLogs,
} from './rcloneSidecarRecovery.js';
import type { S3RcloneSpec } from './rcloneVolumeSpec.js';

const MAX_SOCKET_PATH_BYTES = 103;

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
  for (const { localOpRoot, localTargetPath } of layout.mount.localOpTargets) {
    await fs.mkdir(localOpRoot, { recursive: true });
    await tryLazyUnmount(localTargetPath);
  }
  await fs.mkdir(layout.localRcDir, { recursive: true, mode: 0o700 });
  await fs.chmod(layout.localRcDir, 0o700).catch(() => undefined);
  await fs.rm(layout.mount.localRcSocket, { force: true });
  if (layout.localBindingsReadyPath) {
    await fs.rm(layout.localBindingsReadyPath, { force: true });
  }
  await fs.writeFile(layout.rcAuthPath, JSON.stringify(rcAuth), { mode: 0o600 });
}

/** Resolves container-local mount, per-op staging, and RC directories into host paths. */
export async function resolveSidecarHostPaths(
  orchestration: ContainerOrchestrationInterface,
  layout: SidecarLayout,
): Promise<{
  hostMntRoot: string;
  hostMntData: string;
  hostOpRoots: SidecarHostOpRoot[];
  hostRcDir: string;
}> {
  const [hostMntRoot, hostMntData, hostRcDir, hostOpRoots] = await Promise.all([
    orchestration.resolveHostPath(layout.localMntRoot),
    orchestration.resolveHostPath(layout.localMntData),
    orchestration.resolveHostPath(layout.localRcDir),
    Promise.all(
      layout.mount.localOpTargets.map(async ({ opDirKey, localOpRoot }) => ({
        opDirKey,
        hostOpRoot: await orchestration.resolveHostPath(localOpRoot),
      })),
    ),
  ]);
  return { hostMntRoot, hostMntData, hostOpRoots, hostRcDir };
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

/**
 * Stops/deletes the sidecar container, deletes its VFS cache volume, and removes
 * both the volume mountpoint under `<hostDir>/volumes/<name>` and its RC dir
 * ONLY after confirming the sidecar is stopped and no FUSE mount remains active
 * (preventing recursive deletion of remote S3 objects).
 */
export async function removeSidecarResources(
  orchestration: ContainerOrchestrationInterface,
  mount: Pick<
    ActiveRcloneMount,
    'containerName' | 'cacheVolumeName' | 'localBaseDir' | 'localMntData' | 'localOpTargets'
  >,
): Promise<void> {
  await orchestration
    .stopAndDeleteContainer(mount.containerName)
    .catch(() => undefined);
  await orchestration.deleteVolume(mount.cacheVolumeName).catch(() => undefined);

  const stillRunning = !(await isSidecarStopped(orchestration, mount.containerName));
  if (stillRunning) return;

  for (const { localOpRoot, localTargetPath } of mount.localOpTargets) {
    await safeRemoveMountTree(localTargetPath, { allowLazyUnmount: true });
    await pruneEmptyTargetParents(localTargetPath, localOpRoot);
  }
  await safeRemoveMountTree(mount.localMntData, { allowLazyUnmount: true });
  await safeRemoveMountTree(mount.localBaseDir, { allowLazyUnmount: true });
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
  source?: VolumeMountSource;
  verifyMountPropagation?: VerifyMountPropagationFn;
};

/** Prepares, starts, waits for readiness, and probes a single rclone sidecar attempt. */
export async function launchAndVerifySidecar(
  params: LaunchSidecarParams,
): Promise<ActiveRcloneMount> {
  const { orchestration, spec, config, layout, rcAuth, readyTimeoutMs, controller } = params;
  const mountedAt = layout.mount.mountedAt ?? new Date().toISOString();
  const mountStub: ActiveRcloneMount = {
    ...layout.mount,
    hostDataDir: layout.localMntData,
    rcAuth,
    mountedAt,
  };
  let containerId: string | undefined;
  try {
    const started = await startSidecarContainer(params, mountedAt);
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
      bindingsReadyPath:
        layout.mount.ops.length > 0 && !params.verifyMountPropagation
          ? layout.localBindingsReadyPath
          : undefined,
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
  mountedAt: string,
): Promise<{ containerId: string; hostMntData: string }> {
  const { orchestration, jobId, mountId, spec, config, layout, rcAuth, controller } = params;
  await prepareSidecarFilesystem(layout, rcAuth);
  await prepareSidecarContainerAndVolume(orchestration, layout, controller);
  const { hostMntRoot, hostMntData, hostOpRoots, hostRcDir } = await resolveSidecarHostPaths(
    orchestration,
    layout,
  );
  const container = await orchestration.runContainer(
    buildRcloneSidecarOptions(spec, config, {
      jobId,
      mountId,
      containerName: layout.containerName,
      cacheVolumeName: layout.cacheVolumeName,
      hostMntRoot,
      hostOpRoots,
      hostRcDir,
      mountTargetName: layout.mountTargetName,
      rcAuth,
      containerRuntime: orchestration.name,
      source: params.source,
      ops: layout.mount.ops,
      mountedAt,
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
