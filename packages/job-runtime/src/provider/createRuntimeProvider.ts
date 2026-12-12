import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { JobRuntimeServerConfig } from '../config.js';
import type { InlineJob } from '../host/contract.js';
import type { FlowStore } from '../store/FlowStore.js';
import { ContainerProvider } from './ContainerProvider.js';
import { createGpuSampler } from './gpu/gpuSampler.js';
import type { JobResources } from './ports.js';
import { RcloneMountManager } from './rclone/RcloneMountManager.js';
import {
  DEFAULT_RCLONE_CACHE_MAX_SIZE,
  DEFAULT_RCLONE_IMAGE,
  DEFAULT_RCLONE_MIN_FREE_SPACE,
  type RcloneSpaceReclaimer,
} from './rclone/rcloneVolumeSpec.js';
import { SshAccessManager } from './SshAccessManager.js';
import { sshSidecarFilters } from './sshSidecar.js';

export type CreateRuntimeProviderOptions = {
  orchestration: ContainerOrchestrationInterface;
  store: FlowStore;
  resources: JobResources;
  config: Pick<
    JobRuntimeServerConfig,
    'jobAddress' | 'hostDir' | 'frp' | 'rcloneMount'
  >;
  inline?: Pick<InlineJob, 'noSwap'>;
  reclaimSpace?: RcloneSpaceReclaimer;
};

/** Wires a job's `SshAccessManager`, `RcloneMountManager`, and `ContainerProvider`. */
export function createRuntimeProvider(
  options: CreateRuntimeProviderOptions,
): {
  sshAccess: SshAccessManager;
  provider: ContainerProvider;
  closeVolumes: () => Promise<void>;
} {
  const { orchestration, store, resources, config, inline, reclaimSpace } = options;
  const sshAccess = new SshAccessManager(store, (jobId) =>
    orchestration.getContainersByLabels(sshSidecarFilters(jobId), { all: true }),
  );
  const rcloneMounts = new RcloneMountManager(
    orchestration,
    (image, pullOpts) => resources.pullImage(image, pullOpts),
    {
      jobId: config.jobAddress,
      hostDir: config.hostDir,
      config: config.rcloneMount ?? {
        image: DEFAULT_RCLONE_IMAGE,
        cacheMaxSize: DEFAULT_RCLONE_CACHE_MAX_SIZE,
        minFreeSpace: DEFAULT_RCLONE_MIN_FREE_SPACE,
      },
      reclaimSpace,
    },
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
      rcloneMounts,
    },
  );
  return {
    sshAccess,
    provider,
    closeVolumes: () => rcloneMounts.unmountAll(),
  };
}
