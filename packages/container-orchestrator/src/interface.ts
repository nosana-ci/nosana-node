import {
  Container,
  ImageInfo,
  Image,
  Volume,
  VolumeCreateResponse,
  VolumeInspectInfo,
  ContainerCreateOptions,
  ContainerInspectInfo,
  ContainerInfo,
} from 'dockerode';
import type { DockerAuth } from '@nosana/kit';
import type { RestartPolicy } from '@nosana/types';

import { ReturnedStatus } from './types.js';

export type MountPropagation =
  | 'private'
  | 'rprivate'
  | 'shared'
  | 'rshared'
  | 'slave'
  | 'rslave';

export type RunContainerArgs = {
  name?: string;
  networks?: { [key: string]: {} };
  cmd?: string[];
  gpu?: boolean;
  requires_network_mode?: boolean;
  volumes?: Array<{
    dest: string;
    name: string;
    readonly?: boolean;
    type?: 'volume' | 'bind';
    propagation?: MountPropagation;
  }>;
  labels?: Record<string, string>;
  env?: { [key: string]: string };
  work_dir?: string;
  entrypoint?: string | string[];
  restart_policy?: RestartPolicy;
  aliases?: string[] | undefined;
  runtime?: string;
  bind_network_to_container?: string;
  /**
   * Whether a resync may reap this container. Job containers leave it unset and
   * are tracked; the node's persistent proxies pass `false` so they survive a
   * resync that runs between jobs.
   */
  track?: boolean;
  security?: {
    capDrop?: string[];
    /** Capabilities added back after `capDrop` (`--cap-add`). */
    capAdd?: string[];
    pidsLimit?: number;
    /** Shares the host's PID namespace (`--pid host`): every process is visible. */
    hostPid?: boolean;
    /** Lifts the AppArmor and SELinux confinement the runtime applies by default. */
    unconfined?: boolean;
    /** Keeps the container's processes from gaining privileges (setuid etc.). */
    noNewPrivileges?: boolean;
    noSwap?: boolean;
    /** Replaces the default seccomp profile: docker takes `profile`, podman reads the file at `path`. */
    seccomp?: { profile: string; path: string };
  };
  /** The user (`uid[:gid]`) the container runs as; the image's by default. */
  user?: string;
  /** Supplementary groups (gids) for the container's user (`--group-add`). */
  group_add?: string[];
  /** Size of `/dev/shm` in bytes (`--shm-size`); the runtime's default when unset. */
  shm_size?: number;
  /**
   * Runs between create and start with the container handle, so files can be
   * put in place before the entrypoint runs. A failure removes the created
   * container and fails the run.
   */
  beforeStart?: (container: Container) => Promise<void>;
};

export interface ContainerOrchestrationInterface {
  teeRuntime?: string;
  /** The GPU devices jobs are given (the node's `--gpu`). */
  gpu: string;
  name: string;
  socketPath: string;
  getConnection(): any;

  pullImage(
    image: string,
    auth?: DockerAuth,
    controller?: AbortController,
    force?: boolean,
  ): Promise<void>;
  hasImage(image: string): Promise<boolean>;
  getImage(image: string): Promise<Image>;
  listImages(): Promise<ImageInfo[]>;
  deleteImage(image: string, controller?: AbortController): Promise<void>;

  createNetwork(name: string, controller?: AbortController): Promise<void>;
  hasNetwork(name: string): Promise<boolean>;
  deleteNetwork(name: string, controller?: AbortController): Promise<void>;

  createVolume(
    name?: string,
    controller?: AbortController,
  ): Promise<VolumeCreateResponse>;
  getVolume(name: string): Promise<Volume>;
  hasVolume(name: string): Promise<boolean>;
  getRawVolume(name: string): Promise<Volume>;
  listVolumes(): Promise<VolumeInspectInfo[]>;
  deleteVolume(name: string, controller?: AbortController): Promise<void>;

  getContainerByName(name: string): Promise<Container | undefined>;
  getContainersByName(names: string[]): Promise<Container[]>;
  /**
   * Containers matching every filter, each `key=value` or a bare `key` that
   * only has to be present. Running ones unless `all` is set.
   */
  getContainersByLabels(
    labels: string[],
    options?: { all?: boolean },
  ): Promise<Container[]>;
  /** The same selection as {@link getContainersByLabels}, as listings. */
  listContainersByLabels(
    labels: string[],
    options?: { all?: boolean },
  ): Promise<ContainerInfo[]>;
  /** A handle on a container by id or name; no round trip. */
  getContainer(id: string): Container;
  /**
   * The host-side path behind a path the node sees. The node may run in a
   * container with the runtime socket mounted elsewhere, and the daemon
   * resolves bind sources on the host.
   */
  resolveHostPath(path: string): Promise<string>;

  runContainer(
    args: ContainerCreateOptions,
    controller?: AbortController,
  ): Promise<Container>;

  runFlowContainer(
    image: string,
    args: RunContainerArgs,
  ): Promise<Container>;

  stopContainer(id: string, controller?: AbortController): Promise<void>;
  stopAndDeleteContainer(
    id: string,
    controller?: AbortController,
  ): Promise<ContainerInspectInfo | undefined>;
  isContainerExited(id: string): Promise<boolean>;
  doesContainerExist(id: string): Promise<boolean>;

  healthy(): Promise<ReturnedStatus>;
  check(): Promise<void>;
}
