import {
  ExposedPort,
  Flow,
  JobDefinition,
  getExposePorts,
  isOpExposed,
  Operation,
  OperationArgsMap,
  OperationType,
  Ops,
  parseShmSize,
  Resource,
} from '@nosana/kit';
import EventEmitter from 'events';
import Dockerode from 'dockerode';
import {
  ContainerOrchestrationInterface,
  GROUP_LABEL,
  JOB_LABEL,
  liveAbortSignal,
  OP_INDEX_LABEL,
  OP_LABEL,
  REVISION_LABEL,
  RunContainerArgs,
} from '@nosana/container-orchestrator';
import { deploymentExposeId } from '@nosana/common';

import type { OrchestrationProvider } from '../taskManager/ports/index.js';
import type {
  ContainerProviderConfig,
  JobResources,
  ProviderFlowStore,
  SshSidecarSeeder,
} from './ports.js';
import { ContainerStateManager } from './ContainerStateManager.js';
import { ExposedPortHealthCheck } from './ExposedPortHealthCheck.js';
import { generateProxies, generateUrlSecretObject } from './expose.js';
import { JobVolumes } from './JobVolumes.js';
import { withSshSidecar } from './sshSidecar.js';
import { promiseTimeoutWrapper } from './timeoutPromiseWrapper.js';
import type { GpuSampler } from './gpu/gpuSampler.js';
import { gpuStats, type GpuStat } from './gpu/gpuStats.js';

// Running op containers of another revision are recreated, not resumed. 1: seccomp profile.
const OP_CONTAINER_REVISION = '1';

/** The containers an operation runs as: its own, its frpc, a SEV-SNP bridge. */
type OperationContainers = {
  container: Dockerode.Container;
  frpcContainer: Dockerode.Container;
  bridgeContainer?: Dockerode.Container;
  /** The runtime's word for the operation's container, for the log. */
  status: string;
  /** When the operation's container started, for one found already started. */
  startedAt?: number;
};

/**
 * Runs a job's operations as containers: pulls their images, fetches their
 * remote resources, publishes their exposed ports through frpc (with an SSH
 * gateway beside it) and health checks them, then follows each container to
 * its exit and removes what it created. Whatever it needs from its host (the
 * flow records, the shared image and resource cache, SSH key seeding) comes in
 * through the ports in ./ports.ts.
 */
export class ContainerProvider implements OrchestrationProvider {
  private readonly jobVolumes: JobVolumes;

  constructor(
    public readonly containerOrchestration: ContainerOrchestrationInterface,
    private readonly flows: ProviderFlowStore,
    private readonly resources: JobResources,
    private readonly seedSshSidecar: SshSidecarSeeder,
    private readonly config: ContainerProviderConfig,
  ) {
    this.jobVolumes = new JobVolumes(containerOrchestration, config.cloudVolumes, {
      allowPrivateEndpoints: config.allowPrivateS3Endpoints, reportNodeError: config.reportNodeError,
    });
  }

  private hostSocketPath?: Promise<string>;
  /** The runtime socket as a host path, which is what a bind source must be. */
  public resolveHostSocketPath(): Promise<string> {
    return (this.hostSocketPath ??= this.containerOrchestration.resolveHostPath(
      this.containerOrchestration.socketPath,
    ));
  }

  async taskManagerContainerRunOperation(
    flow: Flow,
    op: Operation<'container/run'>,
    controller: AbortController,
    emitter: EventEmitter,
  ) {
    let stateManager: ContainerStateManager | undefined;
    let exposedPortHealthCheck: ExposedPortHealthCheck | undefined;

    if (controller.signal.aborted) {
      emitter.emit('exit', { exitCode: 0 });
      emitter.emit('end');
      return;
    }

    try {
      // The operation's containers are named after the flow and the
      // operation's index, which is the only handle a later sidecar has on them.
      const index = getOpStateIndex(flow.jobDefinition.ops, op.id);
      const name = flow.id + '-' + index;

      const gpu = getGpu(op.args, flow);
      const ports = getExposePorts(op);
      // A liveness probe restarts the container under the running op, so the
      // state manager has to know a stop may not be the op finishing.
      const restartsOnUnhealthy = ports.some((port) =>
        port.health_checks?.some(
          (check) => check.continuous && check.restart_on_failure,
        ),
      );
      const exposed = isOpExposed(op as Operation<'container/run'>);

      // The op only declares that it wants a TEE; the node's configured
      // runtime decides how that is fulfilled.
      const teeRuntime = op.args.trusted_execution_env
        ? this.containerOrchestration.teeRuntime
        : undefined;

      let idMaps: Map<string, ExposedPort> = new Map();
      const proxies: any[] = [];
      let isLoadBalanced = false;
      let deploymentHash: string | undefined;

      if (exposed) {
        /**
         * because of the introduction of deployment_id(load balancing key) instead of using flow.id we use deployment_id for more
         * deterministic url generation
         */
        isLoadBalanced = !!flow.jobDefinition.deployment_id;
        deploymentHash = isLoadBalanced
          ? deploymentExposeId(flow.jobDefinition.deployment_id!, flow.project)
          : undefined;

        const generated = generateProxies(
          this.config.frp.serverAddr,
          flow.id,
          op,
          index,
          ports,
          name,
          op.id,
          deploymentHash,
        );
        idMaps = generated.idMap;
        proxies.push(...generated.proxies);
      }

      const networks = { [name]: {} };
      const runFrpc = async () => {
        let sidecarConfig: RunContainerArgs = this.generateFrpcContainerConfig(
          name,
          networks,
          flow,
          proxies,
          isLoadBalanced,
          deploymentHash,
        );
        // Keys are job wide and may have been authorized before this
        // operation started; the seed runs between create and start.
        sidecarConfig = withSshSidecar(sidecarConfig, {
          jobId: flow.id,
          opIndex: index,
          runtime: {
            name: this.containerOrchestration.name,
            socketPath: await this.resolveHostSocketPath(),
          },
          prepare: (sidecar) => this.seedSshSidecar(flow.id, sidecar),
        });
        return this.containerOrchestration.runFlowContainer(
          this.config.frp.containerImage,
          sidecarConfig,
        );
      };

      // A sidecar that restarted mid-job (a crash, the swap to a newer image)
      // finds the operation's containers where the one before it left them,
      // and follows them on instead of starting the operation again: the
      // workload never notices. Its records carry the rest of the operation.
      let containers = await this.findOperationContainers(
        name,
        teeRuntime === 'SEV-SNP',
      );
      const resumed = containers !== undefined;
      emitter.emit('start', { resumed });

      if (containers) {
        await this.jobVolumes.adoptMounts(op.id, op.args.volumes, flow.jobDefinition);
        emitter.emit('log', `Operation resumed on container ${name}, ${containers.status}`, 'info');
        // A private port's hostname is random, so its frpc can't be made again.
        if (containers.status === 'running' && !op.args.private) {
          await this.resources.pullImage(this.config.frp.containerImage, { controller });
          if (await this.isFrpcOutdated(containers.frpcContainer)) {
            await this.containerOrchestration.stopAndDeleteContainer(`frpc-${name}`);
            containers.frpcContainer = await runFrpc();
          }
        }
      } else {
        // Whatever an earlier sidecar left behind under these names and could
        // not be followed on (a container created but never started, one of
        // the three missing) is removed rather than resumed from. The runtime
        // refuses to create a container whose name is still taken, and all
        // three are recreated below.
        for (const leftover of [name, `frpc-${name}`, `bridge-${name}`]) {
          if (await this.containerOrchestration.doesContainerExist(leftover)) {
            await this.containerOrchestration.stopAndDeleteContainer(leftover);
          }
        }

        await this.resources.pullImage(op.args.image, {
          auth: op.args.authentication?.docker,
          controller,
          project: flow.project,
        });

        const volumes = await this.jobVolumes.resolveMounts(flow.id, op.args.volumes, controller, flow.jobDefinition, { opId: op.id });
        const entrypoint = getEntrypoint(op.args, flow);
        const work_dir = getWorkingDir(op.args, flow);
        const cmd = parseOpArgsCmd(op.args.cmd);
        const env = {
          ...getGlobalEnv(flow),
          ...op.args.env,
          NOSANA_ID: flow.id,
        };
        const aliases = getAliases(op.args);

        await this.containerOrchestration.createNetwork(name, controller);

        await this.resources.pullImage(this.config.frp.containerImage, {
          controller,
        });

        const frpcContainer = await runFrpc();

        if (exposed) {
          if (op.args.private) {
            this.flows.updateflowStateSecret(flow.id, {
              [flow.id]: generateUrlSecretObject(this.config.frp.serverAddr, idMaps, op.id),
              urlmode: 'private',
            });
            emitter.emit('flow:secrets-updated', {
              flowId: flow.id,
              opId: op.id,
            });
          } else {
            const newSecret = generateUrlSecretObject(this.config.frp.serverAddr, idMaps, op.id);

            const currentSecrets =
              this.flows.getFlowSecret(flow.id, flow.id) || {};
            const mergedSecrets = {
              ...currentSecrets,
              ...newSecret,
            };

            this.flows.updateflowStateSecret(flow.id, {
              [flow.id]: mergedSecrets,
              urlmode: 'public',
            });
            emitter.emit('flow:secrets-updated', {
              flowId: flow.id,
              opId: op.id,
            });
          }
        }

        if (op.args.resources) {
          // transformCollections has already resolved any SpreadMarker objects by this point
          const resourceVolumes = await this.resources.getResourceVolumes(
            (op.args.resources as Resource[]) ?? [],
            controller,
            { id: flow.id, opIndex: index },
            flow.project,
          );
          volumes.push(...resourceVolumes);
        }

        const createContainerOptions: RunContainerArgs = {
          name,
          cmd,
          env,
          networks,
          requires_network_mode: isOpExposed(
            op as Operation<'container/run'>,
          ),
          gpu,
          entrypoint,
          work_dir,
          volumes,
          aliases,
          restart_policy: op.args.restart_policy,
          ...(op.args.shm_size
            ? { shm_size: parseShmSize(op.args.shm_size) }
            : {}),
          runtime: teeRuntime,
          security: {
            seccomp: await this.config.workloadSeccomp(),
            ...(this.config.noSwap ? { noSwap: true } : {}),
          },
          labels: {
            [JOB_LABEL]: flow.id,
            [OP_LABEL]: op.id,
            [GROUP_LABEL]: op.execution?.group ?? op.id,
            [OP_INDEX_LABEL]: index.toString(),
            [REVISION_LABEL]: OP_CONTAINER_REVISION,
          },
        };

        let bridgeContainer: Dockerode.Container | undefined;
        if (teeRuntime === 'SEV-SNP') {
          await this.resources.pullImage("busybox");

          bridgeContainer = await this.containerOrchestration.runFlowContainer(
            "busybox",
            {
              name: `bridge-${name}`,
              cmd: ['sleep', 'infinity'],
              labels: { [JOB_LABEL]: flow.id },
              aliases: createContainerOptions.aliases
            })

          delete createContainerOptions.aliases;
          createContainerOptions.bind_network_to_container = `container:bridge-${name}`;
        }

        const container = await this.containerOrchestration.runFlowContainer(
          op.args.image ?? flow.jobDefinition.global?.image!,
          createContainerOptions
        );

        containers = { container, frpcContainer, bridgeContainer, status: 'running' };
      }

      const { container, frpcContainer, bridgeContainer } = containers;

      // The container is running (image pull is already done). This is the
      // point the op-execution timeout clock starts from, so pull time isn't
      // counted against it; a container found running has used some of its
      // time already.
      emitter.emit(
        'container:started',
        containers.startedAt ? { startedAt: containers.startedAt } : undefined,
      );

      const startedInfo = await container.inspect();

      emitter.emit('updateOpState', { providerId: container.id });

      if (bridgeContainer) {
        const bridgeInfo = await bridgeContainer.inspect();

        if (bridgeInfo.NetworkSettings?.Networks["NOSANA_GATEWAY"].IPAddress) {
          emitter.emit('setContainerInternalIp', bridgeInfo.NetworkSettings.Networks["NOSANA_GATEWAY"].IPAddress);
        }
      } else if (startedInfo.NetworkSettings?.Networks["NOSANA_GATEWAY"].IPAddress) {
        emitter.emit('setContainerInternalIp', startedInfo.NetworkSettings.Networks["NOSANA_GATEWAY"].IPAddress);
      }

        stateManager = new ContainerStateManager(
          container,
          controller,
          emitter,
          op.args.restart_policy,
          restartsOnUnhealthy,
          gpu && this.config.gpu
            ? containerGpuStat(this.config.gpu)
            : undefined,
        );
        // The logs up to the earlier sidecar's last line are in the records;
        // the stream picks up after it.
        if (resumed) {
          const lastLog = this.flows.getOpState(flow.id, index)?.logs?.at(-1);
          if (lastLog?.timestamp) stateManager.resumeLogsAfter(lastLog.timestamp);
        }
        await stateManager.startMonitoring();

        if (exposed) {
          exposedPortHealthCheck = new ExposedPortHealthCheck(
            flow.id,
            frpcContainer,
            emitter,
            name,
            restartsOnUnhealthy
              ? () => stateManager!.restartContainer()
              : undefined,
          );

          exposedPortHealthCheck.addExposedPortsMap(idMaps);
          exposedPortHealthCheck.startServiceExposedUrlHealthCheck();
        } else {
          emitter.emit('healthcheck:startup:success');
        }

        await stateManager.waitForExit();

        // `wait()` reporting the exit and the log stream finishing its final
        // flush are independent; drain the stream before results are read off
        // the logs so the last line (e.g. the op's result) isn't lost.
        await stateManager.waitForLogsDrained();

      const info = await promiseTimeoutWrapper(
        container.inspect({
          abortSignal: liveAbortSignal(controller.signal),
        }),
        360,
        controller,
      );

      emitter.emit('exit', { exitCode: info.State.ExitCode });
    } catch (error) {
      emitter.emit('log', error, 'error');
      emitter.emit('error', error);
    }

    // Clean up resources
    stateManager?.stopMonitoring();
    exposedPortHealthCheck?.stopAllHealthChecks();
    exposedPortHealthCheck = undefined;

    emitter.emit('end');
  }

  /**
   * An operation's containers as the sidecar before this one left them, when
   * they can be followed on: the operation's own, started (running, or exited
   * meanwhile, which is then its exit), with the frpc beside it, and the
   * bridge of a SEV-SNP operation. Nothing when any is missing or the
   * operation's was created but never started: it is then run again.
   */
  private async findOperationContainers(
    name: string,
    bridged: boolean,
  ): Promise<OperationContainers | undefined> {
    const [container, frpcContainer, bridgeContainer] = await Promise.all([
      this.containerOrchestration.getContainerByName(name),
      this.containerOrchestration.getContainerByName(`frpc-${name}`),
      bridged
        ? this.containerOrchestration.getContainerByName(`bridge-${name}`)
        : undefined,
    ]);
    if (!container || !frpcContainer || (bridged && !bridgeContainer)) {
      return undefined;
    }

    const { State, Config } = await container.inspect();
    if (!State.Running && State.Status !== 'exited') return undefined;
    if (State.Running && Config?.Labels?.[REVISION_LABEL] !== OP_CONTAINER_REVISION) {
      console.log(`Recreating ${name}: it was created by an older job runtime`);
      return undefined;
    }

    const startedAt = Date.parse(State.StartedAt);
    return {
      container,
      frpcContainer,
      bridgeContainer,
      status: State.Status,
      startedAt: Number.isFinite(startedAt) ? startedAt : undefined,
    };
  }

  /** Whether an frpc runs on an image other than the configured one. */
  private async isFrpcOutdated(frpc: Dockerode.Container): Promise<boolean> {
    const image = await this.containerOrchestration.getImage(this.config.frp.containerImage);
    return (await frpc.inspect()).Image !== (await image.inspect()).Id;
  }

  public generateFrpcContainerConfig(
    name: string,
    networks: {
      [p: string]: {};
    },
    /** The job the proxies publish for: only its id and deployment are read. */
    flow: { id: string; jobDefinition: Pick<JobDefinition, 'deployment_id'> },
    proxies: any[],
    isLoadBalanced: boolean,
    deploymentHash: string | undefined,
  ) {
    return {
      name: 'frpc-' + name,
      cmd: ['/entrypoint.sh'],
      networks,
      requires_network_mode: true,
      env: {
        FRP_SERVER_ADDR: this.config.frp.serverAddr,
        FRP_SERVER_PORT: this.config.frp.serverPort.toString(),
        NOSANA_ID: flow.id,
        FRP_PROXIES: JSON.stringify(proxies),
        DEPLOYMENT_ID: flow.jobDefinition.deployment_id ?? '',
        JOB_ID: flow.id,
        ...(this.config.frp.token && {
          FRP_USER: flow.id,
          FRP_TOKEN: this.config.frp.token,
        }),
        ...(isLoadBalanced && {
          FRP_LB_GROUP_KEY: deploymentHash,
        }),
      },
    };
  }

  async taskManagerContainerStopRunOperation(
    flow: Flow,
    op: Operation<'container/run'>,
    emitter?: EventEmitter,
  ): Promise<void> {
    try {
      const index = getOpStateIndex(flow.jobDefinition.ops, op.id);
      const name = flow.id + '-' + index;

      const [opContainer, getSupportContainers] = await Promise.all([
        this.containerOrchestration.getContainerByName(name),
        this.containerOrchestration.getContainersByName([`frpc-${name}`, `bridge-${name}`]),
      ]);

      if (opContainer) {
        const info = await this.containerOrchestration.stopAndDeleteContainer(
          opContainer.id,
        );
        if (info) {
          this.flows.updateOpStateExitCode(
            flow.id,
            index,
            info.State.ExitCode,
          );
          this.flows.setOpStateDiagnosticsState(flow.id, index, {
            ...info.State,
            RestartCount: info.RestartCount,
          });
        }
      }

      await this.jobVolumes.detachOp(op.id);

      if (getSupportContainers) {
        await Promise.all(
          getSupportContainers.map((container) =>
            this.containerOrchestration.stopAndDeleteContainer(container.id)
          )
        );
      }

      await this.containerOrchestration.deleteNetwork(name);
    } catch (error) {
      emitter?.emit('log', error, 'error');
      throw error;
    }
  }

  /**
   * Runs a full container operation lifecycle:
   * 1. Starts the container, emits lifecycle events, waits for completion or error.
   * 2. Then stops and cleans up the container, network, and associated Docker resources.
   *
   * This function ties together both the **execution** and **cleanup** stages for a containerized operation.
   *
   * The steps are:
   * - Emits 'start' → Pulls container image (if needed) → Creates volume/network (if needed)
   * - Runs container with correct args/env/entrypoint
   * - Follows logs and emits 'log' → Waits for completion → Emits 'exit' or 'error'
   * - Regardless of outcome, cleans up resources (containers, networks, optional image)
   *
   * Emits:
   * - 'start': when the operation begins
   * - 'log': every time stdout/stderr produces output
   * - 'updateOpState': to attach container ID
   * - 'exit': when the operation finishes successfully or with failure
   * - 'error': when something crashes
   * - 'end': always, after cleanup
   *
   * @param flow - The job flow this operation is part of
   * @param op - The specific container operation to run
   * @param controller - AbortController to support cancellation
   * @param emitter - EventEmitter to stream logs and events from the container lifecycle
   */
  async taskManagerContainerStartRunandStopOperation(
    flow: Flow,
    op: Operation<'container/run'>,
    controller: AbortController,
    emitter: EventEmitter,
  ) {
    try {
      await this.taskManagerContainerRunOperation(
        flow,
        op,
        controller,
        emitter,
      );
    } finally {
      await this.taskManagerContainerStopRunOperation(flow, op, emitter);
    }
  }

  async taskManagerVolumeStartRunandStopOperation(
    flow: Flow,
    op: Operation<'container/create-volume'>,
    controller: AbortController,
    emitter: EventEmitter,
  ) {
    await this.taskManagerVolumeCreateOperation(flow, op, controller, emitter);
    /**
     * we don't put the volume stop here because it will delete the volume that
     * might be used by other operations in the group, we will leave that for the
     * final clean up.
     * await this.taskManagerVolumeStopOperation(flow, op, emitter)
     */
  }

  async taskManagerVolumeCreateOperation(
    flow: Flow,
    op: Operation<'container/create-volume'>,
    controller: AbortController,
    emitter: EventEmitter,
  ) {
    if (controller.signal.aborted) {
      emitter.emit('exit', { exitCode: 0 });
      emitter.emit('end');
      return;
    }

    try {
      emitter.emit('start');

      const name = await this.jobVolumes.ensure(
        flow.id,
        op.args.name,
        controller,
      );

      emitter.emit('updateOpHost', { name });
      emitter.emit('healthcheck:startup:success');

      emitter.emit('exit', { exitCode: 0 });
    } catch (error) {
      emitter.emit('log', error, 'error');
      emitter.emit('error', error);
    }
    emitter.emit('end');
  }

  async taskManagerVolumeStopOperation() {
    // Job volumes are shared across operations and mid-job revisions,
    // and removed once the job finishes by cleanupJobResources.
  }

  public runTaskManagerOperation(
    flow: Flow,
    op: Operation<OperationType>,
    controller: AbortController,
    emitter: EventEmitter,
  ): Promise<void> {
    switch (op.type) {
      case 'container/run':
        return this.taskManagerContainerStartRunandStopOperation(
          flow,
          op as Operation<'container/run'>,
          controller,
          emitter,
        );

      case 'container/create-volume':
        return this.taskManagerVolumeStartRunandStopOperation(
          flow,
          op as Operation<'container/create-volume'>,
          controller,
          emitter,
        );

      default:
        throw new Error(`operation type '${op.type}' not supported`);
    }
  }

  public stopTaskManagerOperation(
    flow: Flow,
    op: Operation<OperationType>,
    emitter?: EventEmitter,
  ): Promise<void> {
    switch (op.type) {
      case 'container/run':
        return this.taskManagerContainerStopRunOperation(
          flow,
          op as Operation<'container/run'>,
          emitter,
        );

      case 'container/create-volume':
        return this.taskManagerVolumeStopOperation();

      default:
        throw new Error(`operation type '${op.type}' not supported`);
    }
  }
}

function getOpStateIndex(ops: Ops, opId: string): number {
  const index = ops.findIndex((op) => op.id === opId);

  if (index === -1) {
    throw new Error(`Operation not found for ID: ${opId}`);
  }

  return index;
}

function parseOpArgsCmd(
  cmd: OperationArgsMap['container/run']['cmd'],
): string[] | undefined {
  if (typeof cmd !== 'string') return cmd;
  return ['/bin/sh', '-c', cmd];
}

function getGlobalEnv(flow: Flow) {
  return flow.jobDefinition.global && flow.jobDefinition.global.env
    ? flow.jobDefinition.global.env
    : {};
}

function getWorkingDir(arg: OperationArgsMap['container/run'], flow: Flow) {
  return arg.work_dir ||
    !flow.jobDefinition.global ||
    !flow.jobDefinition.global.work_dir
    ? arg.work_dir
    : flow.jobDefinition.global.work_dir;
}

function getEntrypoint(arg: OperationArgsMap['container/run'], flow: Flow) {
  return arg.entrypoint ||
    !flow.jobDefinition.global ||
    !flow.jobDefinition.global.entrypoint
    ? arg.entrypoint
    : flow.jobDefinition.global.entrypoint;
}

function getGpu(arg: OperationArgsMap['container/run'], flow: Flow) {
  return (
    arg.gpu || (flow.jobDefinition.global && flow.jobDefinition.global.gpu)
  );
}

function getAliases(args: OperationArgsMap['container/run']) {
  if (!args.aliases) return undefined;
  if (typeof args.aliases === 'string') return args.aliases.split(',');
  return args.aliases;
}

/** A GPU container's stat: the host's GPUs in whole (see gpuStats). */
function containerGpuStat(
  sample: GpuSampler,
): () => Promise<GpuStat | undefined> {
  return async () => {
    const devices = await sample();
    return devices ? gpuStats(devices) : undefined;
  };
}
