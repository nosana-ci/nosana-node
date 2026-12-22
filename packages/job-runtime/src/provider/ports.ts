import type { Container } from 'dockerode';
import type { DockerAuth, OpState, Resource } from '@nosana/kit';
import type { MountPropagation } from '@nosana/container-orchestrator';

import type { OpVolumeTarget } from './cloudVolumes/volumeAttachments.js';
import type { GpuSampler } from './gpu/gpuSampler.js';
import type { RcloneNodeErrorReporter } from './rclone/rcloneConfig.js';
import type { S3RcloneSpec } from './rclone/rcloneVolumeSpec.js';
import type { WorkloadSeccomp } from './workloadSeccomp.js';

/** A cloud volume an operation's job definition gives it, and where. */
export type DefinitionCloudVolume = {
  spec: S3RcloneSpec;
  target: string;
  readonly: boolean;
};

/** Cloud-backed volumes plugged into `JobVolumes` (`JobCloudVolumes`). */
export interface CloudVolumeMounter {
  /**
   * Forgets where the earlier containers of `opId` had volumes, before a new
   * container is created for it: the new one gets what its definition gives.
   */
  detachOp(opId: string): Promise<void>;
  /**
   * The host path to bind at `target.target` in `target.opId`'s new
   * container, or `undefined` when the volume was unmounted from the job and
   * the container goes without it.
   */
  ensureMount(
    spec: S3RcloneSpec,
    target: OpVolumeTarget,
    controller?: AbortController,
  ): Promise<string | undefined>;
  /** Takes up the volumes of an operation whose container a restarted job runtime follows on. */
  adoptMounts(opId: string, volumes: readonly DefinitionCloudVolume[]): Promise<void>;
}

/**
 * The flow records the container provider writes on top of the task
 * manager's: exposed URLs (kept in the flow's secrets) and how an operation's
 * container ended. It reads an operation's state for the logs an earlier
 * sidecar recorded, when it follows on a container that one started.
 */
export interface ProviderFlowStore {
  getOpState(id: string, opIndex: number): OpState | undefined;
  getFlowSecret(id: string, key: string): any | undefined;
  updateflowStateSecret(id: string, updatedFields: { [key: string]: any }): void;
  updateOpStateExitCode(id: string, opIndex: number, exitCode: number): void;
  setOpStateDiagnosticsState(
    id: string,
    opIndex: number,
    state: OpState['diagnostics']['state'],
  ): void;
}

/** A volume mounted into an operation's container. */
export type VolumeMount = {
  dest: string;
  name: string;
  readonly?: boolean;
  type?: 'volume' | 'bind';
  propagation?: MountPropagation;
};

/**
 * The images and remote resources a job uses, out of a cache shared by every
 * job on the host and kept by the node. Who owns a private image or a
 * project-locked resource is recorded there, so a job of another project
 * re-authenticates rather than reuse a copy it is not entitled to.
 */
export interface JobResources {
  /**
   * Makes `image` local: pulled, or the cached copy when `project` may use
   * it. `auth` is the registry login of a private image.
   */
  pullImage(
    image: string,
    options?: { auth?: DockerAuth; controller?: AbortController; project?: string },
  ): Promise<void>;
  /** The volumes holding an operation's remote resources, fetched if missing. */
  getResourceVolumes(
    resources: Resource[],
    controller: AbortController,
    job: { id: string; opIndex: number },
    project: string,
  ): Promise<VolumeMount[]>;
}

/**
 * Writes a job's SSH host key and authorized keys into an operation's SSH
 * sidecar, between its create and its start.
 */
export type SshSidecarSeeder = (jobId: string, sidecar: Container) => Promise<void>;

/** Where exposed ports are published, and the frpc image that does it. */
export type ContainerProviderConfig = {
  frp: { serverAddr: string; serverPort: number; containerImage: string; token?: string };
  /** Adds a `gpu` block to a GPU operation's stats. */
  gpu?: GpuSampler;
  /** Keeps every operation's container out of swap (see InlineJob.noSwap). */
  noSwap?: boolean;
  /** The seccomp profile of every operation's container. */
  workloadSeccomp: () => Promise<WorkloadSeccomp>;
  /** The job's cloud volumes, shared by every operation in it. */
  cloudVolumes?: CloudVolumeMounter;
  /** Allow private/internal S3 endpoints (for local Docker S3 dev/testing). */
  allowPrivateS3Endpoints?: boolean;
  /** Forwards sanitized raw volume errors to the node's host-manager errors API. */
  reportNodeError?: RcloneNodeErrorReporter;
};
