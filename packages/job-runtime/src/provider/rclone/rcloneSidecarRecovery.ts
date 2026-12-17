import { describeError } from '@nosana/common';
import {
  JOB_LABEL,
  SERVICE_LABEL,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import {
  RCLONE_MOUNT_ID_LABEL,
  RCLONE_MOUNT_SERVICE,
  RCLONE_MOUNTED_AT_LABEL,
  RCLONE_VOLUME_NAME_LABEL,
  RCLONE_VOLUME_READONLY_LABEL,
  RCLONE_VOLUME_SOURCE_LABEL,
  type VolumeMountSource,
} from './rcloneConfig.js';
import { extractRcloneLogErrors } from './rcloneErrors.js';
import { decodeContainerLogs } from './rcloneMountProbe.js';
import { postRcloneRc, type VfsStatsResponse } from './rcloneRcClient.js';
import {
  buildSidecarLayout,
  mountTrackingKey,
  readPersistedRcAuth,
  type ActiveRcloneMount,
  type SidecarLayout,
} from './rcloneSidecarLayout.js';
import { isValidVolumeName, rcloneMountId, type S3RcloneSpec } from './rcloneVolumeSpec.js';

const LOG_TAIL_LINES = 250;
const SECRET_ENV_PREFIXES = [
  'RCLONE_CONFIG_REMOTE_ACCESS_KEY_ID=',
  'RCLONE_CONFIG_REMOTE_SECRET_ACCESS_KEY=',
  'RCLONE_RC_PASS=',
] as const;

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

/** Returns the number of currently open VFS file handles on `mount`, or 0 if unavailable. */
export async function readVfsOpenFileCount(
  mount: Pick<ActiveRcloneMount, 'localRcSocket' | 'rcAuth'>,
): Promise<number> {
  try {
    const stats = await postRcloneRc<VfsStatsResponse>(
      mount.localRcSocket,
      '/vfs/stats',
      {},
      { auth: mount.rcAuth },
    );
    return typeof stats.inUse === 'number' && stats.inUse > 0 ? stats.inUse : 0;
  } catch {
    return 0;
  }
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

  const config = await readSidecarConfig(orchestration, layout.containerName);
  const labels = config?.Labels;
  const existingMountId = labels?.[RCLONE_MOUNT_ID_LABEL];
  if (existingMountId && existingMountId !== layout.mount.mountId) return undefined;

  const hostDataDir = await orchestration
    .resolveHostPath(layout.localMntData)
    .catch(() => undefined);
  if (!hostDataDir) return undefined;

  const rcAuth = await readPersistedRcAuth(layout.rcAuthPath);
  const secrets = mergeSecrets(layout.mount.secrets, extractEnvSecrets(config?.Env), rcAuth?.pass);
  const source = parseSourceLabel(labels?.[RCLONE_VOLUME_SOURCE_LABEL]) ?? layout.mount.source;
  const readonly =
    labels?.[RCLONE_VOLUME_READONLY_LABEL] !== undefined
      ? labels[RCLONE_VOLUME_READONLY_LABEL] === 'true'
      : layout.mount.readonly;
  const mountedAt = labels?.[RCLONE_MOUNTED_AT_LABEL] ?? layout.mount.mountedAt;
  const candidate: ActiveRcloneMount = {
    ...layout.mount,
    hostDataDir,
    rcAuth,
    secrets,
    source,
    readonly,
    mountedAt,
  };
  return (await isSidecarHealthy(orchestration, candidate)) ? candidate : undefined;
}

/** Re-adopts already-running job-definition sidecars matching `specs`. */
export async function adoptDefinitionSidecars(params: {
  orchestration: ContainerOrchestrationInterface;
  jobId: string;
  hostDir: string;
  specs: readonly S3RcloneSpec[];
  skipKeys: ReadonlySet<string>;
}): Promise<Array<{ key: string; mount: ActiveRcloneMount }>> {
  const adoptedList: Array<{ key: string; mount: ActiveRcloneMount }> = [];
  for (const spec of params.specs) {
    const mountId = rcloneMountId(spec);
    const key = mountTrackingKey('job-definition', spec.volumeName, mountId);
    if (params.skipKeys.has(key)) continue;
    const layout = buildSidecarLayout({
      jobId: params.jobId,
      hostDir: params.hostDir,
      mountId,
      volumeName: spec.volumeName,
      secrets: [spec.accessKeyId, spec.secretAccessKey],
      readonly: spec.readonly,
      source: 'job-definition',
    });
    const adopted = await tryAdoptRunningSidecar(params.orchestration, layout);
    if (adopted) adoptedList.push({ key, mount: adopted });
  }
  return adoptedList;
}

/** Finds running rclone sidecars for this job not tracked in memory (e.g. after restart). */
export async function discoverUntrackedSidecars(
  orchestration: ContainerOrchestrationInterface,
  jobId: string,
  hostDir: string,
  trackedKeys: ReadonlySet<string>,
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
    const mount = await recoverSingleSidecar(
      orchestration,
      info,
      { jobId, hostDir, trackedKeys, knownSecrets },
    );
    if (mount) recovered.push(mount);
  }
  return recovered;
}

async function recoverSingleSidecar(
  orchestration: ContainerOrchestrationInterface,
  info: { Id?: string; Labels?: Record<string, string> },
  ctx: {
    jobId: string;
    hostDir: string;
    trackedKeys: ReadonlySet<string>;
    knownSecrets: readonly string[];
  },
): Promise<ActiveRcloneMount | undefined> {
  const labels = info.Labels;
  const mountId = labels?.[RCLONE_MOUNT_ID_LABEL];
  const volumeName = labels?.[RCLONE_VOLUME_NAME_LABEL] ?? mountId;
  const source = parseSourceLabel(labels?.[RCLONE_VOLUME_SOURCE_LABEL]) ?? 'job-definition';
  if (!mountId || !volumeName) return undefined;
  if (source === 'api' && !isValidVolumeName(volumeName)) return undefined;

  const key = mountTrackingKey(source, volumeName, mountId);
  if (ctx.trackedKeys.has(key)) return undefined;

  const layout = buildSidecarLayout({
    jobId: ctx.jobId,
    hostDir: ctx.hostDir,
    mountId,
    volumeName,
    secrets: ctx.knownSecrets,
    source,
    readonly: labels?.[RCLONE_VOLUME_READONLY_LABEL] === 'true',
    mountedAt: labels?.[RCLONE_MOUNTED_AT_LABEL],
  });
  const config = await readSidecarConfig(orchestration, info.Id ?? layout.containerName);
  const rcAuth = await readPersistedRcAuth(layout.rcAuthPath);
  const secrets = mergeSecrets(ctx.knownSecrets, extractEnvSecrets(config?.Env), rcAuth?.pass);
  const hostDataDir = await orchestration
    .resolveHostPath(layout.localMntData)
    .catch(() => layout.localMntData);
  return { ...layout.mount, hostDataDir, rcAuth, secrets };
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

async function readSidecarConfig(
  orchestration: ContainerOrchestrationInterface,
  containerRef: string,
): Promise<{ Labels?: Record<string, string>; Env?: string[] } | undefined> {
  const container = orchestration.getContainer(containerRef);
  if (typeof container?.inspect !== 'function') return undefined;
  try {
    const info = await container.inspect();
    return info?.Config;
  } catch {
    return undefined;
  }
}

function extractEnvSecrets(env: readonly string[] | undefined): string[] {
  if (!env) return [];
  const extracted: string[] = [];
  for (const entry of env) {
    for (const prefix of SECRET_ENV_PREFIXES) {
      if (entry.startsWith(prefix)) {
        const value = entry.slice(prefix.length);
        if (value) extracted.push(value);
      }
    }
  }
  return extracted;
}

function mergeSecrets(
  base: readonly string[],
  extra: readonly string[],
  rcPass?: string,
): string[] {
  const combined = new Set<string>(base);
  for (const s of extra) combined.add(s);
  if (rcPass) combined.add(rcPass);
  return [...combined];
}

function parseSourceLabel(value: string | undefined): VolumeMountSource | undefined {
  return value === 'api' || value === 'job-definition' ? value : undefined;
}
