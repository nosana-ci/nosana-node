import { describeError } from '@nosana/common';
import {
  JOB_LABEL,
  SERVICE_LABEL,
  type ContainerOrchestrationInterface,
} from '@nosana/container-orchestrator';

import { readLiveAttachments } from './liveAttachmentsRecord.js';
import {
  RCLONE_MOUNT_ID_LABEL,
  RCLONE_MOUNT_SERVICE,
  RCLONE_MOUNTED_AT_LABEL,
  RCLONE_VOLUME_NAME_LABEL,
} from './rcloneConfig.js';
import { extractRcloneLogErrors } from './rcloneErrors.js';
import { decodeContainerLogs } from './rcloneMountProbe.js';
import { postRcloneRc, type VfsStatsResponse } from './rcloneRcClient.js';
import {
  buildSidecarLayout,
  readPersistedRcAuth,
  volumeSidecarName,
  type ActiveRcloneMount,
  type SidecarLayoutInput,
} from './rcloneSidecarLayout.js';
import { isValidVolumeName } from './rcloneVolumeSpec.js';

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

/**
 * Adopts the already-running healthy sidecar an earlier job-runtime process
 * started for `input`'s volume name, when it serves the same configuration.
 * Its mountpoint is found from when it mounted, and its attachments are the
 * live ones last recorded.
 */
export async function tryAdoptRunningSidecar(
  orchestration: ContainerOrchestrationInterface,
  input: Omit<SidecarLayoutInput, 'mountedAt' | 'attachments'>,
): Promise<ActiveRcloneMount | undefined> {
  const containerName = volumeSidecarName(input.jobId, input.volumeName);
  const exists = await orchestration.doesContainerExist(containerName).catch(() => false);
  if (!exists) return undefined;

  const config = await readSidecarConfig(orchestration, containerName);
  const labels = config?.Labels;
  const mountedAt = labels?.[RCLONE_MOUNTED_AT_LABEL];
  if (labels?.[RCLONE_MOUNT_ID_LABEL] !== input.mountId || !mountedAt) return undefined;
  const layout = buildSidecarLayout({ ...input, attachments: [], mountedAt });

  const hostDataDir = await orchestration
    .resolveHostPath(layout.mount.localMntData)
    .catch(() => undefined);
  if (!hostDataDir) return undefined;

  const rcAuth = await readPersistedRcAuth(layout.rcAuthPath);
  const candidate: ActiveRcloneMount = {
    ...layout.mount,
    attachments: await readLiveAttachments(layout.mount.localRcDir),
    hostDataDir,
    rcAuth,
    secrets: mergeSecrets(layout.mount.secrets, extractEnvSecrets(config?.Env), rcAuth?.pass),
  };
  return (await isSidecarHealthy(orchestration, candidate)) ? candidate : undefined;
}

/**
 * Finds running rclone sidecars for this job serving names not in
 * `trackedNames` (e.g. after a job-runtime restart).
 */
export async function discoverUntrackedSidecars(
  orchestration: ContainerOrchestrationInterface,
  jobId: string,
  hostDir: string,
  trackedNames: ReadonlySet<string>,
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
      { jobId, hostDir, trackedNames, knownSecrets },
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
    trackedNames: ReadonlySet<string>;
    knownSecrets: readonly string[];
  },
): Promise<ActiveRcloneMount | undefined> {
  const labels = info.Labels;
  const mountId = labels?.[RCLONE_MOUNT_ID_LABEL];
  const volumeName = labels?.[RCLONE_VOLUME_NAME_LABEL];
  const mountedAt = labels?.[RCLONE_MOUNTED_AT_LABEL];
  if (!mountId || !mountedAt || !isValidVolumeName(volumeName)) return undefined;
  if (ctx.trackedNames.has(volumeName)) return undefined;

  const layout = buildSidecarLayout({
    jobId: ctx.jobId,
    hostDir: ctx.hostDir,
    mountId,
    volumeName,
    secrets: ctx.knownSecrets,
    attachments: [],
    mountedAt,
  });
  const config = await readSidecarConfig(orchestration, info.Id ?? layout.mount.containerName);
  const rcAuth = await readPersistedRcAuth(layout.rcAuthPath);
  const secrets = mergeSecrets(ctx.knownSecrets, extractEnvSecrets(config?.Env), rcAuth?.pass);
  const hostDataDir = await orchestration
    .resolveHostPath(layout.mount.localMntData)
    .catch(() => layout.mount.localMntData);
  const attachments = await readLiveAttachments(layout.mount.localRcDir);
  return { ...layout.mount, attachments, hostDataDir, rcAuth, secrets };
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
