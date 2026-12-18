import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import type { JobDefinition } from '@nosana/kit';

import type { JobRuntimeServerConfig } from '../config.js';
import type { InlineJob } from '../host/contract.js';
import type { FlowStore } from '../store/FlowStore.js';
import { JobCloudVolumes } from './cloudVolumes/JobCloudVolumes.js';
import { ContainerProvider } from './ContainerProvider.js';
import { createGpuSampler } from './gpu/gpuSampler.js';
import { isVmIsolatedContainerRuntime } from './isVmIsolatedContainerRuntime.js';
import { JobVolumeAccessManager } from './JobVolumeAccessManager.js';
import type { JobResources } from './ports.js';
import {
  DEFAULT_RCLONE_CACHE_MAX_SIZE,
  DEFAULT_RCLONE_IMAGE,
  DEFAULT_RCLONE_MIN_FREE_SPACE,
  type RcloneMountReporter,
  type RcloneNodeErrorReporter,
  type RcloneSpaceReclaimer,
  type RcloneUnmountReport,
} from './rclone/rcloneConfig.js';
import { RcloneMountManager } from './rclone/RcloneMountManager.js';
import { collectJobS3Secrets, declaredS3VolumeNames } from './rclone/rcloneVolumeSpec.js';
import { SshAccessManager } from './SshAccessManager.js';
import { sshSidecarFilters } from './sshSidecar.js';
import { prepareWorkloadSeccomp, type WorkloadSeccomp } from './workloadSeccomp.js';
import { ContainerVolumeBinds } from './volumeBinds/ContainerVolumeBinds.js';
import { watchVolumeRebinds } from './volumeBinds/watchVolumeRebinds.js';

export type CreateRuntimeProviderOptions = {
  orchestration: ContainerOrchestrationInterface;
  store: FlowStore;
  resources: JobResources;
  config: Pick<
    JobRuntimeServerConfig,
    'jobAddress' | 'hostDir' | 'frp' | 'rcloneMount' | 'teeRuntime' | 'volumeBinds'
  >;
  inline?: Pick<InlineJob, 'noSwap'>;
  reclaimSpace?: RcloneSpaceReclaimer;
  reportVolume?: RcloneMountReporter;
  reportNodeError?: RcloneNodeErrorReporter;
  runtimeLog?: { phase: RcloneMountReporter };
  /** Effective min-free-space floor from the active market/node seed (GiB). */
  seedMinDiskSpaceGb?: number;
};

/**
 * Wires a job's `SshAccessManager`, its cloud volumes (`RcloneMountManager`,
 * `JobCloudVolumes`, `JobVolumeAccessManager`) and `ContainerProvider`.
 * Volumes change in running containers only where volume binds are enabled
 * and the runtime shares the node's kernel.
 */
export function createRuntimeProvider(
  options: CreateRuntimeProviderOptions,
): {
  sshAccess: SshAccessManager;
  volumeAccess: JobVolumeAccessManager;
  provider: ContainerProvider;
  /** Before each job definition runs, readies the job's cloud volumes for it (see JobCloudVolumes). */
  followNewDefinition: (definition: JobDefinition) => Promise<void>;
  closeVolumes: () => Promise<RcloneUnmountReport>;
} {
  const { orchestration, store, resources, config, inline, reclaimSpace } = options;
  const report =
    options.reportVolume ??
    (options.runtimeLog
      ? (level, message) => options.runtimeLog?.phase(level, message)
      : undefined);
  const sshAccess = new SshAccessManager(store, (jobId) =>
    orchestration.getContainersByLabels(sshSidecarFilters(jobId), { all: true }),
  );
  const rcloneConfig = resolveRcloneConfig(config.rcloneMount, options.seedMinDiskSpaceGb);

  const rcloneMounts = new RcloneMountManager(
    orchestration,
    (image, pullOpts) => resources.pullImage(image, pullOpts),
    {
      jobId: config.jobAddress,
      hostDir: config.hostDir,
      config: rcloneConfig,
      reclaimSpace,
      report,
      reportNodeError: options.reportNodeError,
      getJobSecrets: () => collectJobS3Secrets(store.getJobDefinitions(config.jobAddress)),
    },
  );
  const binds =
    config.volumeBinds && !isVmIsolatedContainerRuntime(config.teeRuntime)
      ? new ContainerVolumeBinds({ orchestration, jobId: config.jobAddress })
      : undefined;
  const cloudVolumes = new JobCloudVolumes(rcloneMounts, {
    binds,
    reportNodeError: options.reportNodeError,
  });
  const volumeAccess = new JobVolumeAccessManager(cloudVolumes, {
    allowPrivateEndpoints: rcloneConfig.allowPrivateEndpoints === true,
    reportNodeError: options.reportNodeError,
  });
  let seccomp: Promise<WorkloadSeccomp> | undefined;
  const restarts =
    binds &&
    watchVolumeRebinds(orchestration, binds.opContainerLabels(), (id) =>
      cloudVolumes.rebindContainer(id),
    );
  const provider = new ContainerProvider(
    orchestration,
    store,
    resources,
    (jobId, sidecar) => sshAccess.prepare(jobId, sidecar),
    {
      frp: config.frp,
      gpu: createGpuSampler(),
      noSwap: inline?.noSwap === true,
      // Once per job: rewriting the file could race a podman create reading it.
      workloadSeccomp: () =>
        (seccomp ??= prepareWorkloadSeccomp(config.hostDir, orchestration)),
      cloudVolumes,
      allowPrivateS3Endpoints: rcloneConfig.allowPrivateEndpoints === true,
      reportNodeError: options.reportNodeError,
    },
  );
  return {
    sshAccess,
    volumeAccess,
    provider,
    followNewDefinition: (definition) =>
      cloudVolumes.followNewDefinition(declaredS3VolumeNames(definition)),
    closeVolumes: () => {
      restarts?.stop();
      return rcloneMounts.unmountAll();
    },
  };
}

function resolveRcloneConfig(
  configured: JobRuntimeServerConfig['rcloneMount'],
  seedMinDiskSpaceGb?: number,
) {
  const base = configured ?? {
    image: DEFAULT_RCLONE_IMAGE,
    cacheMaxSize: DEFAULT_RCLONE_CACHE_MAX_SIZE,
    minFreeSpace: DEFAULT_RCLONE_MIN_FREE_SPACE,
  };
  if (seedMinDiskSpaceGb && seedMinDiskSpaceGb > 0 && !configured?.minFreeSpace) {
    return { ...base, minFreeSpace: `${seedMinDiskSpaceGb}G` };
  }
  return base;
}
