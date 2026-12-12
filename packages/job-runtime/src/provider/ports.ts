import type { Container } from 'dockerode';
import type { DockerAuth, OpState, Resource, Volume } from '@nosana/kit';

import type { GpuSampler } from './gpu/gpuSampler.js';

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
export type VolumeMount = { dest: string; name: string; readonly?: boolean };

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
  /**
   * Ensures a single named shared volume exists in the project-scoped 24h
   * cache and returns its Docker/Podman volume name (used by legacy
   * `container/create-volume` ops).
   */
  ensureSharedVolume(
    name: string,
    controller: AbortController,
    project?: string,
  ): Promise<string>;
  /**
   * Resolves job-defined shared volumes (`op.args.volumes`) to cached
   * Docker/Podman volume mounts, creating each volume on first use and scoping
   * it to `project` so it persists across operations and jobs for 24 hours.
   */
  getSharedVolumes(
    volumes: Volume[],
    controller: AbortController,
    project?: string,
  ): Promise<VolumeMount[]>;
}

/**
 * Writes a job's SSH host key and authorized keys into an operation's SSH
 * sidecar, between its create and its start.
 */
export type SshSidecarSeeder = (jobId: string, sidecar: Container) => Promise<void>;

/** Where exposed ports are published, and the frpc image that does it. */
export type ContainerProviderConfig = {
  frp: { serverAddr: string; serverPort: number; containerImage: string };
  /** Adds a `gpu` block to a GPU operation's stats. */
  gpu?: GpuSampler;
  /** Keeps every operation's container out of swap (see InlineJob.noSwap). */
  noSwap?: boolean;
};
