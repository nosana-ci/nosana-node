import { Container } from 'dockerode';
import { OperationError } from '@nosana/common';
import type { OrchestrationHooks } from '../hooks.js';
import { DockerContainerOrchestration } from '../docker/index.js';
import { RunContainerArgs } from '../interface.js';
import { createPodmanRunOptions } from './utils/createPodmanRunOptions.js';
import { ensurePodmanSharedMount } from './podmanSharedMountPatch.js';
import { fetch, Agent, RequestInit, Response } from 'undici';
import { liveAbortSignal } from '../utils/liveAbortSignal.js';

const LIBPOD_API = 'http://localhost/v4.5.0/libpod';

export class PodmanContainerOrchestration extends DockerContainerOrchestration {
  private dispatcher: Agent;
  private sharedMountPatched = false;
  public name: string = 'podman';

  constructor(
    socketPath: string,
    gpu: string,
    teeRuntime?: string,
    hooks: OrchestrationHooks = {},
  ) {
    super(socketPath, gpu, teeRuntime, hooks);
    // The parent's copy, with `~` expanded; undici takes the path literally.
    this.dispatcher = new Agent({ connect: { socketPath: this.socketPath } });
  }

  async libPodAPICall(path: string, options: RequestInit): Promise<Response> {
    return fetch(`${LIBPOD_API}${path}`, { ...options, dispatcher: this.dispatcher });
  }

  async healthy() {
    const result = await super.healthy();
    if (result.status) await this.ensureSharedMountOnce();
    return result;
  }

  /** Temporary run-once self-patch for existing `nosana/podman` containers. */
  private async ensureSharedMountOnce(): Promise<void> {
    if (this.sharedMountPatched) return;
    this.sharedMountPatched = true;
    await ensurePodmanSharedMount(this);
  }

  async createNetwork(
    _name: string,
    controller?: AbortController,
  ): Promise<void> {
    try {
      await this.ensureSharedMountOnce();
      if (await this.hasNetwork('NOSANA_GATEWAY')) return;
      await this.docker.createNetwork({
        Name: 'NOSANA_GATEWAY',
        IPAM: {
          Driver: 'bridge',
          Config: [{ Subnet: '192.168.101.0/24', Gateway: '192.168.101.1' }],
        },
        abortSignal: liveAbortSignal(controller?.signal),
      });
    } catch (error) {
      throw OperationError.wrap(error, 'resource-error');
    }
  }

  async runFlowContainer(
    image: string,
    args: RunContainerArgs,
  ): Promise<Container> {
    try {
      let error: any;
      // Incase of error, retry 3 times
      for (let i = 0; i < 3; i++) {
        // Sleep between retries to try and let podman image copying finalise
        await new Promise((res) => setTimeout(res, 3000 * i));
        const create = await this.libPodAPICall(`/containers/create`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(
            createPodmanRunOptions(image, this.withHookLabels(args), this.gpu),
          ),
        });

        if (create.status === 201) {
          const createResult: any = await create.json();
          const container = this.docker.getContainer(createResult.Id);
          this.recordContainer(container.id, args.name, args.track);
          try {
            if (args.beforeStart) await args.beforeStart(container);
            const start = await this.libPodAPICall(
              `/containers/${createResult.Id}/start`,
              {
                method: 'POST',
              },
            );
            if (start.status !== 204) {
              const message = ((await start.json()) as any).message;
              throw new Error('Cannot start container: ' + message);
            }
          } catch (error) {
            // A created container holds its name whether it ran or not, and
            // nothing else can take that name until it is gone.
            await this.stopAndDeleteContainer(createResult.Id);
            throw error;
          }
          return container;
        }

        error = await create.json();
        if (error.message !== `${image}: image not known`) break;
      }

      throw error;
    } catch (error) {
      throw OperationError.wrap(error, 'container-runtime-error');
    }
  }
}
