import {
  Container,
  ImageInfo,
  Image,
  Volume,
  VolumeCreateResponse,
  VolumeInspectInfo,
  ContainerCreateOptions,
  ContainerInspectInfo,
} from 'dockerode';
import { DockerAuth, RestartPolicy } from '@nosana/sdk';

import { ReturnedStatus } from '../types.js';

// export interface ContainerOrchestrationInterface {
//   getConnection(): any;

//   pullImage(image: string, authorisation?: DockerAuth): Promise<ReturnedStatus>;
//   hasImage(image: string): Promise<boolean>;
//   getImage(image: string): Promise<Image>;
//   listImages(): Promise<ImageInfo[]>;
//   deleteImage(image: string): Promise<ReturnedStatus>;

//   createNetwork(name: string): Promise<ReturnedStatus>;
//   hasNetwork(name: string): Promise<boolean>;
//   deleteNetwork(name: string): Promise<ReturnedStatus>;

//   createVolume(name?: string): Promise<ReturnedStatus<VolumeCreateResponse>>;
//   getVolume(name: string): Promise<ReturnedStatus<Volume>>;
//   hasVolume(name: string): Promise<boolean>;
//   getRawVolume(name: string): Promise<Volume>;
//   listVolumes(): Promise<VolumeInspectInfo[]>;
//   deleteVolume(name: string): Promise<ReturnedStatus>;

//   getContainersByName(names: string[]): Promise<Container[]>;

//   getContainer(id: string): Promise<Container>;
//   runContainer(
//     args: ContainerCreateOptions,
//     addAbortListener?: boolean,
//   ): Promise<ReturnedStatus<Container>>;
//   runFlowContainer(
//     image: string,
//     args: RunContainerArgs,
//     addAbortListener?: boolean,
//   ): Promise<ReturnedStatus<Container>>;
//   stopContainer(id: string): Promise<ReturnedStatus>;
//   stopAndDeleteContainer(id: string): Promise<ReturnedStatus>;
//   isContainerExited(id: string): Promise<ReturnedStatus<boolean>>;
//   doesContainerExist(id: string): Promise<ReturnedStatus<boolean>>;

//   healthy(): Promise<ReturnedStatus>;
//   check(): Promise<string>;

//   healthy(): Promise<ReturnedStatus>;
//   check(): Promise<string>;

//   getProtocol(): string;
// }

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
    pidsLimit?: number;
    /** Keeps the container's processes from gaining privileges (setuid etc.). */
    noNewPrivileges?: boolean;
  };
  /** Shares the host's pid namespace with the container (`--pid=host`). */
  pid_mode?: 'host';
  /**
   * Runs between create and start with the container handle, so files can be
   * put in place before the entrypoint runs. A failure removes the created
   * container and fails the run.
   */
  beforeStart?: (container: Container) => Promise<void>;
};

export interface ContainerOrchestrationInterface {
  teeRuntime?: string;
  name: string;
  host: string;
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
  check(): Promise<string>;

  getProtocol(): string;
}
