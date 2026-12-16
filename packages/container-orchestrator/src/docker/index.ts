import { existsSync } from 'fs';
import os from 'os';
import { OperationError } from '@nosana/common';
import {
  Container,
  ContainerCreateOptions,
  ImageInfo,
  Image,
  Volume,
  VolumeCreateResponse,
  VolumeInspectInfo,
  ContainerInspectInfo,
  ContainerInfo,
} from 'dockerode';
import { DockerAuth } from '@nosana/kit';

import type { OrchestrationHooks } from '../hooks.js';
import { DockerExtended } from './dockerExtended/index.js';
import {
  ContainerOrchestrationInterface,
  RunContainerArgs,
} from '../interface.js';

import { ReturnedStatus } from '../types.js';
import { createDockerRunOptions } from './createDockerRunOptions.js';
import { liveAbortSignal } from '../utils/liveAbortSignal.js';

/** Docker writes `/.dockerenv` into every container, podman `/run/.containerenv`. */
function insideContainer(): boolean {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv');
}

/**
 * `path` as a host path through the mount holding it, the most specific when
 * mounts nest; undefined when none holds it. Podman reports a destination as
 * it was given, trailing slash and all.
 */
function hostPathThrough(
  mounts: { Source?: string; Destination?: string }[],
  path: string,
): string | undefined {
  let through: { source: string; dest: string } | undefined;
  for (const { Source, Destination } of mounts) {
    const dest = Destination?.replace(/\/+$/, '');
    if (!Source || !dest) continue;
    if (path !== dest && !path.startsWith(`${dest}/`)) continue;
    if (!through || dest.length > through.dest.length) {
      through = { source: Source.replace(/\/+$/, ''), dest };
    }
  }
  return through && through.source + path.slice(through.dest.length);
}

export class DockerContainerOrchestration
  implements ContainerOrchestrationInterface {
  public docker: DockerExtended;
  public socketPath: string;
  public name: string = 'docker';
  public gpu: string = 'all';
  public teeRuntime?: string;
  public listeners = new Map<string, Array<() => Promise<void>>>();

  constructor(
    socketPath: string,
    gpu: string,
    teeRuntime?: string,
    protected hooks: OrchestrationHooks = {},
  ) {
    this.gpu = gpu;
    this.teeRuntime = teeRuntime;
    if (socketPath.startsWith('~')) {
      socketPath = socketPath.replace('~', os.homedir());
    }
    this.socketPath = socketPath;
    this.docker = new DockerExtended({ socketPath }, hooks.pullProgress);
  }

  async checkCustomRuntimeAvailability(runtime: string): Promise<boolean> {
    // TODO: implement a better check for custom runtimes by creating and starting a basic container with the runtime
    try {
      const info = await this.docker.info();
      if (info.Runtimes && info.Runtimes[runtime]) {
        return true;
      }
      return false;
    } catch (error) {
      return false;
    }
  }

  async getContainerByName(name: string): Promise<Container | undefined> {
    const containers = await this.docker
      .listContainers({ all: true })
      .catch((_) => {
        throw new Error('could not get containers');
      });

    const matchedContainer = containers.find((container) =>
      container.Names.includes(`/${name}`),
    );

    if (!matchedContainer) return undefined;

    return this.docker.getContainer(matchedContainer.Id);
  }

  async getContainersByName(names: string[]): Promise<Container[]> {
    try {
      const containers = await this.docker.listContainers({ all: true });

      const matchedContainers = containers.filter((container) =>
        names.some((name) => container.Names.includes(`/${name}`)),
      );

      if (matchedContainers.length > 0) {
        const containerObjects = matchedContainers.map((containerInfo) =>
          this.docker.getContainer(containerInfo.Id),
        );

        return containerObjects;
      } else {
        return [];
      }
    } catch (_) {
      throw new Error('could not get containers');
    }
  }

  async getContainersByLabels(
    labels: string[],
    options: { all?: boolean } = {},
  ): Promise<Container[]> {
    const containers = await this.listContainersByLabels(labels, options);
    return containers.map((info) => this.docker.getContainer(info.Id));
  }

  async listContainersByLabels(
    labels: string[],
    options: { all?: boolean } = {},
  ): Promise<ContainerInfo[]> {
    try {
      return await this.docker.listContainers({
        all: options.all ?? false,
        filters: {
          label: labels,
          ...(options.all ? {} : { status: ['running'] }),
        },
      });
    } catch (_) {
      throw new Error('could not get containers');
    }
  }

  getContainer(id: string): Container {
    return this.docker.getContainer(id);
  }

  async resolveHostPath(path: string): Promise<string> {
    // On a bare host the path already is a host path.
    if (!insideContainer()) return path;
    try {
      // A container's hostname is its id unless overridden, so this finds
      // this process's own container.
      const self = await this.docker.getContainer(os.hostname()).inspect();
      return hostPathThrough(self.Mounts ?? [], path) ?? path;
    } catch (_) {
      // Not found by hostname: nosana/podman runs every container in its own
      // UTS namespace (utsns="host"), so all of them have its hostname. Ours
      // is among the running containers with a mount holding the path; when
      // those all map it to one host path, that is ours.
    }
    try {
      const sources = new Set(
        (await this.docker.listContainers()).map((info) =>
          hostPathThrough(info.Mounts ?? [], path),
        ),
      );
      sources.delete(undefined);
      if (sources.size === 1) return [...sources][0]!;
    } catch (_) {
      // Unresolved, as below.
    }
    return path;
  }

  getConnection() {
    return this.docker;
  }

  async pullImage(
    image: string,
    authorisation?: DockerAuth,
    controller?: AbortController,
    force = false,
  ): Promise<void> {
    try {
      if (controller?.signal.aborted) throw controller.signal.reason;
      // A cached image is reused unless the caller forces a pull. `force` is set
      // for a private image a different project owns: the pull then re-verifies
      // this project's credentials against the registry (reusing cached layers)
      // and fails a job that cannot authenticate, rather than handing it a copy
      // another project pulled. The owning project and public images reuse the
      // cache with no registry round-trip, so a cached node stays usable offline.
      if (!force && (await this.docker.hasImage(image))) return;

      await this.docker.promisePull(
        image,
        controller ?? new AbortController(),
        authorisation,
      );
    } catch (error) {
      throw OperationError.wrap(error, 'image-pull-error');
    }
  }

  async hasImage(image: string): Promise<boolean> {
    return await this.docker.hasImage(image);
  }

  async getImage(image: string): Promise<Image> {
    return this.docker.getImage(image);
  }

  async listImages(): Promise<ImageInfo[]> {
    return this.docker.listImages();
  }

  async deleteImage(
    image: string,
    controller?: AbortController,
  ): Promise<void> {
    if (await this.docker.hasImage(image)) {
      await this.docker
        .getImage(image)
        .remove({ force: true, abortSignal: liveAbortSignal(controller?.signal) });
    }
  }

  async createNetwork(
    _name: string,
    controller?: AbortController,
  ): Promise<void> {
    try {
      if (await this.hasNetwork('NOSANA_GATEWAY')) return;
      await this.docker.createNetwork({
        Name: 'NOSANA_GATEWAY',
        Driver: 'bridge',
        IPAM: {
          Driver: 'default',
          Config: [{ Subnet: '192.168.101.0/24', Gateway: '192.168.101.1' }],
        },
        abortSignal: liveAbortSignal(controller?.signal),
      });
    } catch (error) {
      throw OperationError.wrap(error, 'resource-error');
    }
  }

  async hasNetwork(name: string): Promise<boolean> {
    const networks = await this.docker.listNetworks();
    return networks.some((network) => network.Name === name);
  }

  async deleteNetwork(
    name: string,
    controller?: AbortController,
  ): Promise<void> {
    // await this.docker.getNetwork(name).remove({ abortSignal: controller?.signal });
  }

  async createVolume(
    name?: string,
    controller?: AbortController,
  ): Promise<VolumeCreateResponse> {
    try {
      return await this.docker.createVolume({ Name: name });
    } catch (error) {
      throw OperationError.wrap(error, 'resource-error');
    }
  }

  async hasVolume(name: string): Promise<boolean> {
    try {
      const volumes = await this.docker.listVolumes();
      return volumes.Volumes.some((volume) => volume.Name === name);
    } catch (error) {
      return false;
    }
  }

  async listVolumes(): Promise<VolumeInspectInfo[]> {
    return (await this.docker.listVolumes()).Volumes;
  }

  async getVolume(name: string): Promise<Volume> {
    return this.docker.getVolume(name);
  }

  async getRawVolume(name: string): Promise<Volume> {
    return this.docker.getVolume(name);
  }

  async deleteVolume(
    name: string,
    controller?: AbortController,
  ): Promise<void> {
    const volume = this.docker.getVolume(name);

    try {
      await volume.inspect(); // This will throw if the volume doesn't exist
      await volume.remove({ force: true, abortSignal: liveAbortSignal(controller?.signal) });
    } catch (error: any) {
      if (error.statusCode === 404) {
        // Volume doesn't exist, nothing to delete
        return;
      }
      throw error;
    }
  }

  async healthy(): Promise<ReturnedStatus> {
    try {
      const info = await this.docker.info();
      if (typeof info === 'object' && info !== null && info.ID) {
        return { status: true };
      }
      return { status: false, error: new Error('invalid docker info') };
    } catch (error) {
      return { status: false, error };
    }
  }

  setupContainerAbortListener(
    containerId: string,
    controller: AbortController,
  ) {
    if (controller.signal.aborted) {
      this.stopContainer(containerId);
    }

    const stopFunction = async () => {
      await this.stopContainer(containerId);
    };

    controller.signal.addEventListener('abort', stopFunction);
    const current = this.listeners.get(containerId) || [];
    current.push(stopFunction);
    this.listeners.set(containerId, current);
  }

  /**
   * Records a container we started so a resync can reap it if a crash orphans
   * it. Every started container funnels through here, so a new call site is
   * tracked without the caller doing anything; the persistent proxies opt out
   * with `track: false`. Keyed by container id, matching what `inspect().Id`
   * reports at teardown, so the same key untracks it.
   */
  protected recordContainer(id: string, name?: string, track = true): void {
    if (!track) return;
    this.hooks.tracker?.trackContainer(id, { name });
  }

  /** The run's labels, over the ones every container started here carries. */
  protected withHookLabels(args: RunContainerArgs): RunContainerArgs {
    return this.hooks.labels
      ? { ...args, labels: { ...this.hooks.labels, ...args.labels } }
      : args;
  }

  async runContainer(
    args: ContainerCreateOptions,
    controller?: AbortController,
  ): Promise<Container> {
    try {
      if (controller?.signal.aborted) throw controller.signal.reason;
      const container = await this.docker.createContainer({
        ...args,
        ...(this.hooks.labels
          ? { Labels: { ...this.hooks.labels, ...args.Labels } }
          : {}),
        abortSignal: liveAbortSignal(controller?.signal),
      });
      this.recordContainer(container.id, args.name);
      try {
        await container.start();
      } catch (error) {
        await this.stopAndDeleteContainer(container.id);
        throw error;
      }
      if (controller) this.setupContainerAbortListener(container.id, controller);
      return container;
    } catch (error) {
      throw OperationError.wrap(error, 'container-runtime-error');
    }
  }

  async runFlowContainer(
    image: string,
    args: RunContainerArgs,
  ): Promise<Container> {
    try {
      const container = await this.docker.createContainer({
        ...createDockerRunOptions(image, this.withHookLabels(args), this.gpu),
      });

      this.recordContainer(container.id, args.name, args.track);

      try {
        if (args.beforeStart) await args.beforeStart(container);
        await container.start();
      } catch (error) {
        // A created container holds its name whether it ran or not, and nothing
        // else can take that name until it is gone.
        await this.stopAndDeleteContainer(container.id);
        throw error;
      }

      return container;
    } catch (error) {
      throw OperationError.wrap(error, 'container-runtime-error');
    }
  }

  async stopContainer(id: string, controller?: AbortController): Promise<void> {
    const listeners = this.listeners.get(id) || [];
    if (controller) {
      for (const l of listeners)
        controller.signal.removeEventListener('abort', l);
    }
    const container = this.docker.getContainer(id);
    try {
      const info = await container.inspect();
      if (info.State.Status !== 'exited')
        await container.stop({ abortSignal: liveAbortSignal(controller?.signal) });
    } catch { }
  }

  async stopAndDeleteContainer(
    id: string,
    controller?: AbortController,
  ): Promise<ContainerInspectInfo | undefined> {
    const listeners = this.listeners.get(id) || [];
    if (controller) {
      for (const l of listeners)
        controller.signal.removeEventListener('abort', l);
    }
    const container = await this.docker.getContainer(id);
    try {
      // Need to catch in case container is already stopped
      await container.stop({ abortSignal: liveAbortSignal(controller?.signal) }).catch(() => { });
      const info = await container.inspect();
      await container.remove({
        force: true,
        v: true,
        abortSignal: liveAbortSignal(controller?.signal),
      });

      // Removed, so forget it. Keyed by the resolved id, matching what
      // `recordContainer` wrote.
      this.hooks.tracker?.untrackContainer(info.Id);
      return info;
    } catch (error) {
      // A 404 means the container is already gone — Docker auto-removed it on
      // exit, say, or a prior teardown already took it — so it is removed as
      // far as the caller is concerned and its tracking entry must not linger.
      // Any other failure leaves the container in place, so it stays tracked
      // for the next resync to retry rather than being forgotten while alive.
      if ((error as { statusCode?: number }).statusCode === 404) {
        this.hooks.tracker?.untrackContainer(id);
      }
      return undefined;
    }
  }

  async isContainerExited(id: string): Promise<boolean> {
    try {
      const info = await this.docker.getContainer(id).inspect();
      return info.State.Status === 'exited';
    } catch {
      return true;
    }
  }

  async doesContainerExist(id: string): Promise<boolean> {
    try {
      await this.docker.getContainer(id).inspect();
      return true;
    } catch (e: any) {
      if (e.statusCode === 404) return false;
      throw e;
    }
  }

  async check(): Promise<void> {
    const { status, error } = await this.healthy();
    if (!status) {
      throw new Error(
        `error on container orchestration (docker or podman), error: ${error}`,
      );
    }
  }
}


