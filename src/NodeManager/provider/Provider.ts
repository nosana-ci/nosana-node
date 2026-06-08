import {
  createHash,
  ExposedPort,
  Flow,
  getExposePorts,
  isOpExposed,
  Operation,
  OperationArgsMap,
  OperationType,
  Ops,
  Resource,
  TrustedExecutionEnv,
} from '@nosana/sdk';
import EventEmitter from 'events';
import Dockerode from 'dockerode';

import { configs } from '../configs/configs.js';
import { NodeConfigsSingleton } from '../configs/NodeConfigs.js';
import { NodeRepository } from '../repository/NodeRepository.js';
import { ExposedPortHealthCheck } from './ExposedPortHealthCheck.js';
import { s3HelperImage } from '../node/resource/definition/index.js';
import { ResourceManager } from '../node/resource/resourceManager.js';
import { applyLoggingProxyToClass } from '../monitoring/proxy/loggingProxy.js';
import { promiseTimeoutWrapper } from '../utils/timeoutPromiseWrapper.js';
import { liveAbortSignal } from '../utils/liveAbortSignal.js';
import { ContainerOrchestrationInterface, RunContainerArgs } from './containerOrchestration/interface.js';
import {
  generateProxies,
  generateUrlSecretObject,
} from '../utils/expose-util.js';
import { ContainerStateManager } from './ContainerStateManager.js';
import {
  SSH_GATEWAY_CONTAINER_NAME,
  SSH_GATEWAY_HOST_KEYS_DIR,
  SSH_GATEWAY_PORT,
  SSH_JOB_LABEL,
  SSH_OP_INDEX_LABEL,
  SSH_OP_LABEL,
  createSshGatewayProxy,
  extractSshPublicKeys,
  pushSshEphemeralGrant,
  pushSshAuthorizedKeys,
  removeSshAuthorizedKeys,
} from './sshGateway.js';
import {
  createJobTerminalExec,
  type TerminalSession,
} from './webTerminal.js';

export class Provider {
  private readonly frpcImage = configs().frp.containerImage;
  private readonly sshGatewayImage = configs().sshGateway.containerImage;
  private readonly sshGatewayMemoryBytes = 256 * 1024 * 1024;
  private readonly sshGatewayEphemeralGrants = new Map<
    string,
    Map<string, { publicKey: string; expiresAt: Date }>
  >();
  private proxyStartupAbortController: AbortController | undefined = undefined;
  constructor(
    public containerOrchestration: ContainerOrchestrationInterface,
    private repository: NodeRepository,
    private resourceManager: ResourceManager,
  ) {
    applyLoggingProxyToClass(this);
  }

  public async hasTrustedExecutionEnvCapability(required_environment: TrustedExecutionEnv): Promise<boolean> {
    return this.containerOrchestration.teeRuntime === required_environment;
  }

  public async stopReverseProxyApi(address: string): Promise<boolean> {
    const frpc_name = `frpc-api-${address}`;
    const networkName = `api-${address}`;

    if (this.proxyStartupAbortController instanceof AbortController) {
      this.proxyStartupAbortController.abort();
    }

    try {
      // Check if the frpc container exists and stop/delete it
      const doesFrpcExist =
        await this.containerOrchestration.doesContainerExist(frpc_name);
      if (doesFrpcExist) {
        await this.containerOrchestration.stopAndDeleteContainer(frpc_name);
      }

      if (configs().sshGateway.enabled) {
        const doesSshGatewayExist =
          await this.containerOrchestration.doesContainerExist(SSH_GATEWAY_CONTAINER_NAME);
        if (doesSshGatewayExist) {
          await this.containerOrchestration.stopAndDeleteContainer(SSH_GATEWAY_CONTAINER_NAME);
        }
      }

      // check if network then delete
      if (await this.containerOrchestration.hasNetwork(networkName)) {
        await this.containerOrchestration.deleteNetwork(networkName);
      }
    } catch (error) {
      throw error;
    }

    return true;
  }

  // set up reverse proxy api for api handler
  public async setUpReverseProxyApi(
    address: string,
    port: string,
  ): Promise<boolean> {
    try {
      const nodeName = configs().frp.nodeInternalHostName;
      const networkName = `api-${address}`;
      const frpc_name = `frpc-api-${address}`;

      await this.containerOrchestration.createNetwork(networkName);

      const networks: { [key: string]: {} } = {};
      networks[networkName] = {};

      this.proxyStartupAbortController = new AbortController();

      await this.ensureSshGatewayContainer();

      await this.containerOrchestration.pullImage(
        this.frpcImage,
        undefined,
        this.proxyStartupAbortController,
      );

      this.resourceManager.images.setImage(this.frpcImage);

      const doesFrpcExist =
        await this.containerOrchestration.doesContainerExist(frpc_name);

      if (!doesFrpcExist) {
        await this.containerOrchestration.runFlowContainer(this.frpcImage, {
          name: 'frpc-api-' + address,
          cmd: ['-c', '/etc/frp/frpc.toml'],
          networks,
          requires_network_mode: true,
          restart_policy: 'on-failure',
          env: {
            FRP_SERVER_ADDR: configs().frp.serverAddr,
            FRP_SERVER_PORT: configs().frp.serverPort.toString(),
            FRP_PROXIES: JSON.stringify([
              ...this.generateApiFrpcProxies(address, port, nodeName),
            ]),
          },
          volumes: [
            {
              name: `frpc-${address}-logs`,
              dest: '/data',
            },
          ],
        });
      } else {
        const hasFrpcExited =
          await this.containerOrchestration.isContainerExited(frpc_name);

        if (hasFrpcExited) {
          await this.containerOrchestration.stopAndDeleteContainer(frpc_name);

          await this.containerOrchestration.runFlowContainer(this.frpcImage, {
            name: 'frpc-api-' + address,
            cmd: ['-c', '/etc/frp/frpc.toml'],
            networks,
            requires_network_mode: true,
            restart_policy: 'on-failure',
            env: {
              FRP_SERVER_ADDR: configs().frp.serverAddr,
              FRP_SERVER_PORT: configs().frp.serverPort.toString(),
              FRP_PROXIES: JSON.stringify([
                ...this.generateApiFrpcProxies(address, port, nodeName),
              ]),
            },
            volumes: [
              {
                name: `frpc-${address}-logs`,
                dest: '/data',
              },
            ],
          });
        }
      }
    } catch (error) {
      throw error;
    }
    this.proxyStartupAbortController = undefined;
    return true;
  }

  public generateApiFrpcProxies(
    address: string,
    port: string,
    nodeName = configs().frp.nodeInternalHostName,
  ) {
    const proxies: any[] = [
      {
        name: 'API-' + address,
        localIp: nodeName,
        localPorts: port.toString(),
        customDomain: address + '.' + configs().frp.serverAddr,
      },
    ];

    if (configs().sshGateway.enabled) {
      proxies.push(createSshGatewayProxy(address, configs().frp.serverAddr));
    }

    return proxies;
  }

  public async prepareSshAccessForJob(flow: Flow): Promise<void> {
    if (!configs().sshGateway.enabled) return;

    const keys = extractSshPublicKeys(flow.jobDefinition);
    if (keys.length === 0) return;

    await this.ensureSshGatewayContainer();

    const container = await this.containerOrchestration.getContainerByName(
      SSH_GATEWAY_CONTAINER_NAME,
    );
    if (!container) {
      throw new Error('SSH gateway container is not available');
    }

    await pushSshAuthorizedKeys(container, flow.id, keys);
  }

  public async cleanupSshAccessForJob(jobId: string): Promise<void> {
    if (!configs().sshGateway.enabled) return;

    this.sshGatewayEphemeralGrants.delete(jobId);

    const container = await this.containerOrchestration.getContainerByName(
      SSH_GATEWAY_CONTAINER_NAME,
    );
    if (!container) return;

    await removeSshAuthorizedKeys(container, jobId);
  }

  /**
   * Opens an interactive PTY exec session into a running job container for the
   * wallet-authorized web terminal. The authorization check is performed by the
   * caller (the terminal websocket route); this only enforces that the feature
   * is enabled and that we can reach the runtime over a socket.
   */
  public async createJobTerminalSession(
    jobId: string,
    options: { op?: string; cols?: number; rows?: number } = {},
  ): Promise<TerminalSession> {
    if (!configs().webTerminal.enabled) {
      throw new Error('Web terminal is not enabled');
    }

    if (this.containerOrchestration.getProtocol() !== 'socket') {
      throw new Error('Web terminal requires Docker/Podman socket access');
    }

    const docker = this.containerOrchestration.getConnection();

    return createJobTerminalExec(docker, jobId, options);
  }

  public async authorizeEphemeralSshKeyForJob(
    jobId: string,
    publicKey: string,
    expiresAt: Date,
  ): Promise<void> {
    if (!configs().sshGateway.enabled) {
      throw new Error('SSH gateway is not enabled');
    }

    await this.ensureSshGatewayContainer();

    const container = await this.containerOrchestration.getContainerByName(
      SSH_GATEWAY_CONTAINER_NAME,
    );
    if (!container) {
      throw new Error('SSH gateway container is not available');
    }

    const grants = this.sshGatewayEphemeralGrants.get(jobId) ?? new Map();
    grants.set(publicKey, { publicKey, expiresAt });
    this.sshGatewayEphemeralGrants.set(jobId, grants);

    await pushSshEphemeralGrant(container, jobId, publicKey, expiresAt);
  }

  /**
   * Re-pushes the authorized_keys for every active job that requests SSH
   * access. Called after the gateway container is (re)created so a restarted,
   * stateless gateway converges back to the correct set of keys without any
   * persistent storage.
   */
  private async repushAllSshAuthorizedKeys(): Promise<void> {
    const container = await this.containerOrchestration.getContainerByName(
      SSH_GATEWAY_CONTAINER_NAME,
    );
    if (!container) return;

    const flows = this.repository.getFlows();
    for (const flow of Object.values(flows)) {
      const keys = extractSshPublicKeys(flow.jobDefinition);
      if (keys.length === 0) continue;
      try {
        await pushSshAuthorizedKeys(container, flow.id, keys);
      } catch (error) {
        // Best effort: one failing job should not block the others.
      }
    }

    const now = Date.now();
    for (const [jobId, grants] of this.sshGatewayEphemeralGrants.entries()) {
      for (const [publicKey, grant] of grants.entries()) {
        if (grant.expiresAt.getTime() <= now) {
          grants.delete(publicKey);
          continue;
        }

        try {
          await pushSshEphemeralGrant(
            container,
            jobId,
            grant.publicKey,
            grant.expiresAt,
          );
        } catch (error) {
          // Best effort: one failing grant should not block gateway startup.
        }
      }

      if (grants.size === 0) {
        this.sshGatewayEphemeralGrants.delete(jobId);
      }
    }
  }

  private async ensureSshGatewayContainer(): Promise<void> {
    if (!configs().sshGateway.enabled) return;

    if (this.containerOrchestration.getProtocol() !== 'socket') {
      throw new Error('SSH gateway requires Docker/Podman socket access');
    }

    const runtime = this.containerOrchestration.name === 'podman' ? 'podman' : 'docker';
    const socketPath = this.containerOrchestration.host;
    const socketDest =
      runtime === 'podman'
        ? '/run/podman/podman.sock'
        : '/var/run/docker.sock';

    await this.containerOrchestration.pullImage(
      this.sshGatewayImage,
      undefined,
      this.proxyStartupAbortController,
    );
    this.resourceManager.images.setImage(this.sshGatewayImage);

    const exists =
      await this.containerOrchestration.doesContainerExist(SSH_GATEWAY_CONTAINER_NAME);

    if (exists) {
      const exited =
        await this.containerOrchestration.isContainerExited(SSH_GATEWAY_CONTAINER_NAME);
      if (!exited) return;
      await this.containerOrchestration.stopAndDeleteContainer(SSH_GATEWAY_CONTAINER_NAME);
    }

    await this.containerOrchestration.runFlowContainer(this.sshGatewayImage, {
      name: SSH_GATEWAY_CONTAINER_NAME,
      restart_policy: 'on-failure',
      aliases: [SSH_GATEWAY_CONTAINER_NAME],
      env: {
        RUNTIME: runtime,
        DOCKER_HOST: `unix://${socketDest}`,
        CONTAINER_HOST: `unix://${socketDest}`,
        PODMAN_HOST: `unix://${socketDest}`,
      },
      volumes: [
        {
          type: 'bind',
          name: socketPath,
          dest: socketDest,
          readonly: true,
        },
        {
          name: `${SSH_GATEWAY_CONTAINER_NAME}-host-keys`,
          dest: SSH_GATEWAY_HOST_KEYS_DIR,
        },
      ],
      security: {
        capDrop: ['AUDIT_WRITE', 'MKNOD', 'NET_RAW'],
        pidsLimit: 128,
        memoryBytes: this.sshGatewayMemoryBytes,
      },
      labels: {
        'com.nosana.service': 'ssh-gateway',
        'com.nosana.port': SSH_GATEWAY_PORT.toString(),
      },
    });

    // The gateway is stateless: keys live only inside its filesystem, so a
    // freshly created container must be repopulated from active jobs.
    await this.repushAllSshAuthorizedKeys();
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
      emitter.emit('start');
      let frpcContainer;
      let container = await this.containerOrchestration.getContainer(op.id);

      const exist = await this.containerOrchestration.doesContainerExist(op.id);
      const exited = await this.containerOrchestration.isContainerExited(op.id);

      if (exist && !exited && container.id) {
        stateManager = new ContainerStateManager(
          container,
          controller,
          emitter,
          op.args.restart_policy,
        );
        await stateManager.startMonitoring();

        // Reused container is already running (no pull needed) — start the
        // op-execution timeout clock here too.
        emitter.emit('container:started');
      } else {
        await this.containerOrchestration.pullImage(
          op.args.image,
          op.args.authentication?.docker,
          controller,
        );

        if (!op.args.authentication?.docker) {
          this.resourceManager.images.setImage(op.args.image);
        }

        const index = getOpStateIndex(flow.jobDefinition.ops, op.id);
        const name = flow.id + '-' + index;
        const volumes = getVolumes(op.args, flow);
        const gpu = getGpu(op.args, flow);
        const entrypoint = getEntrypoint(op.args, flow);
        const work_dir = getWorkingDir(op.args, flow);
        const cmd = parseOpArgsCmd(op.args.cmd);
        const env = {
          ...getGlobalEnv(flow),
          ...op.args.env,
          NOSANA_ID: flow.id,
        };
        const aliases = getAliases(op.args);

        const networks: { [key: string]: {} } = {};
        let idMaps: Map<string, ExposedPort> = new Map();
        const ports = getExposePorts(op);
        networks[name] = {};
        await this.containerOrchestration.createNetwork(name, controller);

        if (isOpExposed(op as Operation<'container/run'>)) {
          await this.containerOrchestration.pullImage(
            this.frpcImage,
            undefined,
            controller,
          );

          this.resourceManager.images.setImage(this.frpcImage);

          /**
           * because of the introduction of deployment_id(load balancing key) instead of using flow.id we use deployment_id for more
           * deterministic url generation
           */
          const config = NodeConfigsSingleton.getInstance();
          const isLoadBalanced = !!flow.jobDefinition.deployment_id;
          const deploymentHash = isLoadBalanced
            ? // @ts-ignore
            config.options.isNodeRun
              ? flow.jobDefinition.deployment_id
              : createHash(
                `${flow.jobDefinition.deployment_id}:${flow.project}`,
                45,
              )
            : undefined;

          const { proxies, idMap } = generateProxies(
            flow.id,
            op,
            index,
            ports,
            name,
            op.id,
            deploymentHash,
          );
          idMaps = idMap;
          frpcContainer = await this.containerOrchestration.runFlowContainer(
            this.frpcImage,
            this.generateFrpcContainerConfig(
              name,
              networks,
              flow,
              proxies,
              isLoadBalanced,
              deploymentHash,
            ),
          );
          if (op.args.private) {
            this.repository.updateflowStateSecret(flow.id, {
              [flow.id]: generateUrlSecretObject(idMap, op.id),
              urlmode: 'private',
            });
            emitter.emit('flow:secrets-updated', {
              flowId: flow.id,
              opId: op.id,
            });
          } else {
            const newSecret = generateUrlSecretObject(idMap, op.id);

            const currentSecrets =
              this.repository.getFlowSecret(flow.id, flow.id) || {};
            const mergedSecrets = {
              ...currentSecrets,
              ...newSecret,
            };

            this.repository.updateflowStateSecret(flow.id, {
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
          await this.containerOrchestration.pullImage(
            s3HelperImage,
            undefined,
            controller,
          );
          this.resourceManager.images.setImage(s3HelperImage);

          // transformCollections has already resolved any SpreadMarker objects by this point
          const resourceVolumes = await this.resourceManager.getResourceVolumes(
            (op.args.resources as Resource[]) ?? [],
            controller,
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
          runtime: op.args.trusted_execution_env,
          labels: {
            [SSH_JOB_LABEL]: flow.id,
            [SSH_OP_LABEL]: op.id,
            [SSH_OP_INDEX_LABEL]: index.toString(),
          },
        };

        if (op.args.trusted_execution_env) {
          await this.containerOrchestration.pullImage("busybox");
          await this.resourceManager.images.setImage("busybox");

          const bridgeContainer = await this.containerOrchestration.runFlowContainer(
            "busybox",
            {
              name: `bridge-${name}`,
              cmd: ['sleep', 'infinity'],
              aliases: createContainerOptions.aliases
            })

          delete createContainerOptions.aliases;
          createContainerOptions.bind_network_to_container = `container:bridge-${name}`;

          const bridgeInfo = await bridgeContainer.inspect();

          if (bridgeInfo.NetworkSettings?.Networks["NOSANA_GATEWAY"].IPAddress) {
            emitter.emit('setContainerInternalIp', bridgeInfo.NetworkSettings.Networks["NOSANA_GATEWAY"].IPAddress);
          }
        }

        container = await this.containerOrchestration.runFlowContainer(
          op.args.image ?? flow.jobDefinition.global?.image!,
          createContainerOptions
        );

        // The container is now running (image pull is already done). This is the
        // point the op-execution timeout clock starts from, so pull time isn't
        // counted against it.
        emitter.emit('container:started');

        const info = await container.inspect();

        emitter.emit('updateOpState', { providerId: container.id });

        if (!op.args.trusted_execution_env && info.NetworkSettings?.Networks["NOSANA_GATEWAY"].IPAddress) {
          emitter.emit('setContainerInternalIp', info.NetworkSettings.Networks["NOSANA_GATEWAY"].IPAddress);
        }

        stateManager = new ContainerStateManager(
          container,
          controller,
          emitter,
          op.args.restart_policy,
        );
        await stateManager.startMonitoring();

        if (isOpExposed(op)) {
          exposedPortHealthCheck = new ExposedPortHealthCheck(
            flow.id,
            frpcContainer as Dockerode.Container,
            emitter,
            name,
          );

          exposedPortHealthCheck.addExposedPortsMap(idMaps);
          exposedPortHealthCheck.startServiceExposedUrlHealthCheck();
        } else {
          emitter.emit('healthcheck:startup:success');
        }

        await stateManager.waitForExit();
      }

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

  public generateFrpcContainerConfig(
    name: string,
    networks: {
      [p: string]: {};
    },
    flow: Flow,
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
        FRP_SERVER_ADDR: configs().frp.serverAddr,
        FRP_SERVER_PORT: configs().frp.serverPort.toString(),
        NOSANA_ID: flow.id,
        FRP_PROXIES: JSON.stringify(proxies),
        DEPLOYMENT_ID: flow.jobDefinition.deployment_id ?? '',
        JOB_ID: flow.id,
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
          this.repository.updateOpStateExitCode(
            flow.id,
            index,
            info.State.ExitCode,
          );
          this.repository.setOpStateDiagnosticsState(flow.id, index, {
            ...info.State,
            RestartCount: info.RestartCount,
          });
        }
      }

      if (getSupportContainers) {
        await Promise.all(
          getSupportContainers.map((container) =>
            this.containerOrchestration.stopAndDeleteContainer(container.id)
          )
        );
      }

      await this.containerOrchestration.deleteNetwork(name);

      if (
        (
          flow.jobDefinition.ops[index]
            .args as OperationArgsMap['container/run']
        ).authentication?.docker
      ) {
        await this.containerOrchestration.deleteImage(
          (
            flow.jobDefinition.ops[index]
              .args as OperationArgsMap['container/run']
          ).image,
        );
      }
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

      const name = flow.id + '-' + op.args.name;

      const isVolume = await this.containerOrchestration.hasVolume(name);
      if (!isVolume) {
        const volume = await this.containerOrchestration.createVolume(
          name,
          controller,
        );

        emitter.emit('updateOpHost', { name });
        emitter.emit('updateOpState', { providerId: volume.Status });
      }

      emitter.emit('healthcheck:startup:success');

      emitter.emit('exit', { exitCode: 0 });
    } catch (error) {
      emitter.emit('log', error, 'error');
      emitter.emit('error', error);
    }
    emitter.emit('end');
  }

  async taskManagerVolumeStopOperation(
    flow: Flow,
    op: Operation<'container/create-volume'>,
    emitter?: EventEmitter,
  ) {
    try {
      const name = flow.id + '-' + op.args.name;

      const isVolume = await this.containerOrchestration.hasVolume(name);
      if (!isVolume) {
        await this.containerOrchestration.deleteVolume(name);
      }
    } catch (error) {
      emitter?.emit('log', error, 'error');
      throw error;
    }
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
        return this.taskManagerVolumeStopOperation(
          flow,
          op as Operation<'container/create-volume'>,
          emitter,
        );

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

export function parseOpArgsCmd(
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

function getVolumes(arg: OperationArgsMap['container/run'], flow: Flow) {
  const volumes: { dest: string; name: string; readonly?: boolean }[] = [];

  if (arg.volumes && arg.volumes.length > 0) {
    for (let i = 0; i < arg.volumes.length; i++) {
      const volume = arg.volumes[i];
      volumes.push({
        dest: volume.dest,
        name: flow.id + '-' + volume.name,
      });
    }
  }
  return volumes;
}

function getAliases(args: OperationArgsMap['container/run']) {
  if (!args.aliases) return undefined;
  if (typeof args.aliases === 'string') return args.aliases.split(',');
  return args.aliases;
}
