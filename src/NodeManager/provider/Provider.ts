import fs from 'fs/promises';

import { configs } from '../configs/configs.js';
import { NodeRepository } from '../repository/NodeRepository.js';
import { ResourceManager } from '../node/resource/resourceManager.js';
import { applyLoggingProxyToClass } from '@nosana/common';
import { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import {
  JOB_LABEL,
  NODE_LABEL,
  SERVICE_LABEL,
} from '@nosana/container-orchestrator';
import {
  JOB_RUNTIME_CONTAINER_PREFIX,
  JOB_RUNTIME_DATA_DIR,
  JOB_RUNTIME_GID,
  JOB_RUNTIME_HOST_DIR,
  JOB_RUNTIME_PORT,
  JOB_RUNTIME_UID,
  type JobRuntimeConsole,
  type JobRuntimeKind,
} from '@nosana/job-runtime/host';
import { getKit, nodeAddress } from '../sdk/index.js';
import { pkg } from '../../static/index.js';

/** How long a job runtime's address is used before it is looked up again. */
const JOB_RUNTIME_URL_TTL_MS = 5_000;

/** How long to wait before asking a container runtime that failed again. */
const JOB_RUNTIME_RETRY_MS = 5_000;

/**
 * How many times a job's sidecar is looked for before the runtime is given
 * up on: about two minutes, long enough for a daemon coming back after a
 * host restart.
 */
const JOB_RUNTIME_LOOKUP_ATTEMPTS = 24;

/**
 * Whether a container runtime error says there is no such container: a 404,
 * from Docker or from Podman's compatible API alike.
 */
function isNoSuchContainer(error: unknown): boolean {
  return (error as { statusCode?: number } | undefined)?.statusCode === 404;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The node's containers: its API proxy, and each job's runtime sidecar, which
 * runs the job's own.
 */
export class Provider {
  private readonly frpcImage = configs().frp.containerImage;
  private jobRuntimeVolumesSwept = false;
  private readonly jobRuntimeUrls = new Map<string, { url: string; at: number }>();
  private proxyStartupAbortController: AbortController | undefined = undefined;
  constructor(
    public containerOrchestration: ContainerOrchestrationInterface,
    private repository: NodeRepository,
    /** The node's image and resource cache, which a job's sidecar starts from. */
    readonly resourceManager: ResourceManager,
  ) {
    applyLoggingProxyToClass(this);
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
      const networkName = `api-${address}`;
      const frpc_name = `frpc-api-${address}`;

      await this.containerOrchestration.createNetwork(networkName);

      const networks: { [key: string]: {} } = {};
      networks[networkName] = {};

      const startup = new AbortController();
      this.proxyStartupAbortController = startup;

      await this.containerOrchestration.pullImage(
        this.frpcImage,
        undefined,
        startup,
      );

      this.resourceManager.images.setImage(this.frpcImage);

      const doesFrpcExist =
        await this.containerOrchestration.doesContainerExist(frpc_name);

      // Stopped while the image was being pulled, so the proxy is not wanted:
      // creating it now would put back what the caller has taken down.
      if (startup.signal.aborted) {
        throw new Error('API proxy setup was stopped');
      }

      if (!doesFrpcExist) {
        await this.containerOrchestration.runFlowContainer(this.frpcImage, {
          name: 'frpc-api-' + address,
          // The node's persistent API proxy, not a job container: a resync
          // between jobs must leave it running rather than reap it.
          track: false,
          cmd: ['-c', '/etc/frp/frpc.toml'],
          networks,
          requires_network_mode: true,
          restart_policy: 'on-failure',
          env: {
            FRP_SERVER_ADDR: configs().frp.serverAddr,
            FRP_SERVER_PORT: configs().frp.serverPort.toString(),
            FRP_PROXIES: JSON.stringify(this.generateApiFrpcProxies(address, port)),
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
            // The node's persistent API proxy, not a job container: a resync
            // between jobs must leave it running rather than reap it.
            track: false,
            cmd: ['-c', '/etc/frp/frpc.toml'],
            networks,
            requires_network_mode: true,
            restart_policy: 'on-failure',
            env: {
              FRP_SERVER_ADDR: configs().frp.serverAddr,
              FRP_SERVER_PORT: configs().frp.serverPort.toString(),
              FRP_PROXIES: JSON.stringify(this.generateApiFrpcProxies(address, port)),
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

  public generateApiFrpcProxies(address: string, port: string) {
    const { frp } = configs();
    const proxies: any[] = [
      {
        name: 'API-' + address,
        localIp: frp.nodeInternalHostName,
        localPorts: port,
        customDomain: address + '.' + frp.serverAddr,
      },
    ];

    return proxies;
  }

  /**
   * Starts the job's runtime sidecar (packages/job-runtime) with the job's
   * address and the host it runs on, nothing about the job itself: an
   * onchain job it resolves onchain, runs, publishes its job API for at
   * https://<jobId>.<frp server> and pins the result of; an inline run's
   * definition is in the seed in `hostDir`, the job's directory, where the
   * node also serves it its socket (JobRuntimeHost).
   *
   * A sidecar a previous node left behind is replaced; the new one resumes
   * the job from the data volume they share. The sidecar has no restart
   * policy: the node starts it again if it exits before its result (see
   * JobRuntimeSession).
   */
  public async startJobRuntime(
    jobAddress: string,
    hostDir: string,
    kind: JobRuntimeKind,
    /** What its console carries; `entries` for `nosana node run` to render. */
    consoleOutput: JobRuntimeConsole = 'text',
  ): Promise<void> {
    const { jobRuntime, frp, network } = configs();
    const name = JOB_RUNTIME_CONTAINER_PREFIX + jobAddress;
    // A sidecar replaced comes back at another address.
    this.jobRuntimeUrls.delete(jobAddress);

    if (!this.jobRuntimeVolumesSwept) {
      await this.removeOrphanedJobRuntimeVolumes(jobAddress);
      this.jobRuntimeVolumesSwept = true;
    }

    await Promise.all([
      // The sidecar's network, which a node runs on but `nosana node run`
      // may be the first to need.
      this.containerOrchestration.createNetwork('NOSANA_GATEWAY'),
      this.containerOrchestration.stopAndDeleteContainer(name),
      // Cached by pullJobRuntimeImage before the job loop, so normally no pull.
      this.containerOrchestration.pullImage(jobRuntime.containerImage),
    ]);
    // A use, so the cache's resync keeps the image while jobs run on it.
    await this.resourceManager.images.setImage(jobRuntime.containerImage);

    // The same socket path as the SSH sidecar (see withSshSidecar).
    const socketDest =
      this.containerOrchestration.name === 'podman'
        ? '/run/podman/podman.sock'
        : '/var/run/docker.sock';
    const rpc = getKit().config.solana.rpcEndpoint;
    const node = nodeAddress();
    const { teeRuntime, gpu } = this.containerOrchestration;
    const labels = {
      [JOB_LABEL]: jobAddress,
      [NODE_LABEL]: node,
      [SERVICE_LABEL]: 'job-runtime',
    };

    const socketGroup = await this.jobRuntimeSocketGroup();
    await this.ownJobRuntimeVolume(name, jobRuntime.containerImage, labels);

    await this.containerOrchestration.runFlowContainer(jobRuntime.containerImage, {
      name,
      // The image's unprivileged user, in the runtime socket's group so it
      // can use the socket; root only where the socket cannot be shared.
      ...(socketGroup === undefined
        ? { user: '0:0' }
        : { group_add: [String(socketGroup)] }),
      // GPU stats need the device; a node without GPUs (which may have no
      // GPU driver either) gives its sidecar none.
      ...(this.repository.getNodeInfo().gpus.devices.length > 0 ? { gpu: true } : {}),
      pid_mode: 'host',
      networks: { NOSANA_GATEWAY: {} },
      aliases: [name],
      env: {
        JOB_ADDRESS: jobAddress,
        JOB_KIND: kind,
        NODE_ADDRESS: node,
        NOSANA_NETWORK: network,
        ...(rpc ? { SOLANA_RPC: rpc } : {}),
        CONTAINER_RUNTIME: this.containerOrchestration.name,
        DOCKER_SOCKET: socketDest,
        GPU: gpu,
        ...(teeRuntime ? { TEE_RUNTIME: teeRuntime } : {}),
        FRP_SERVER_ADDR: frp.serverAddr,
        FRP_SERVER_PORT: frp.serverPort.toString(),
        FRP_SERVER_IMAGE: this.frpcImage,
        RESOURCE_MANAGER_IMAGE: this.resourceManager.volumes.resourceManagerImage,
        NOSANA_NODE_VERSION: pkg.version,
        JOB_RUNTIME_PORT: JOB_RUNTIME_PORT.toString(),
        // The entries carry their colours; the container has no terminal.
        ...(consoleOutput === 'entries'
          ? { JOB_RUNTIME_CONSOLE: 'entries', FORCE_COLOR: '1' }
          : {}),
      },
      volumes: [
        {
          type: 'bind',
          name: await this.resolveHostSocketPath(),
          dest: socketDest,
          readonly: true,
        },
        { name, dest: JOB_RUNTIME_DATA_DIR },
        {
          type: 'bind',
          name: await this.containerOrchestration.resolveHostPath(hostDir),
          dest: JOB_RUNTIME_HOST_DIR,
        },
      ],
      labels,
      // The socket makes a compromised sidecar root on the host whatever
      // runs inside it, so the container itself gets nothing it does not
      // need: no capabilities (the API, nvidia-smi and /proc need none), no
      // privilege escalation, and a pid budget that fits node plus its
      // nvidia-smi spawns.
      security: {
        capDrop: ['ALL'],
        noNewPrivileges: true,
        pidsLimit: 256,
      },
    });
  }

  /**
   * The group a sidecar needs to use the runtime socket: the socket's own,
   * which is opened to its group where it is root's alone (podman serves its
   * socket that way; docker's is its `docker` group's already). The socket
   * is the one the node itself uses, bound into its container read-write,
   * so the change reaches the socket the sidecar gets bound. Undefined when
   * the socket cannot be read or changed (a TCP endpoint, a dev socket the
   * user does not own), in which case the sidecar runs as root, as it did
   * before, rather than not at all.
   */
  private async jobRuntimeSocketGroup(): Promise<number | undefined> {
    const { socketPath } = this.containerOrchestration;
    try {
      const { gid, mode } = await fs.stat(socketPath);
      if ((mode & 0o060) !== 0o060) {
        await fs.chmod(socketPath, (mode & 0o777) | 0o060);
      }
      return gid;
    } catch (error) {
      console.warn(
        `The runtime socket at ${socketPath} cannot be shared with the job runtime (${error}); the job runtime runs as root.`,
      );
      return undefined;
    }
  }

  /**
   * Makes the job's data volume the sidecar user's. A volume created as the
   * sidecar starts takes the ownership of the image's mount point, which is
   * the user's; one that is already there (a sidecar a previous node left,
   * one that may have run as root) is chowned first, by a one-shot container
   * on the same image, so that the sidecar can write its records.
   */
  private async ownJobRuntimeVolume(
    volume: string,
    image: string,
    labels: Record<string, string>,
  ): Promise<void> {
    if (!(await this.containerOrchestration.hasVolume(volume))) return;
    const name = `${volume}-chown`;
    await this.containerOrchestration.stopAndDeleteContainer(name);
    const container = await this.containerOrchestration.runFlowContainer(image, {
      name,
      user: '0:0',
      entrypoint: [
        'chown',
        '-R',
        `${JOB_RUNTIME_UID}:${JOB_RUNTIME_GID}`,
        JOB_RUNTIME_DATA_DIR,
      ],
      volumes: [{ name: volume, dest: JOB_RUNTIME_DATA_DIR }],
      labels: { ...labels, [SERVICE_LABEL]: 'job-runtime-chown' },
    });
    const { StatusCode } = await container.wait({ condition: 'not-running' });
    await this.containerOrchestration.stopAndDeleteContainer(name);
    if (StatusCode !== 0) {
      throw new Error(
        `The data volume ${volume} could not be made the job runtime's (chown exited ${StatusCode})`,
      );
    }
  }

  /**
   * Whether the job has a sidecar, running or exited: one that outlived the
   * node's last process, to take over. Only the runtime saying there is no
   * such container answers false; a runtime that fails to answer (its daemon
   * still starting after a host restart, say) is asked again, for about two
   * minutes, before its last error is thrown.
   */
  public async hasJobRuntime(jobAddress: string): Promise<boolean> {
    const name = JOB_RUNTIME_CONTAINER_PREFIX + jobAddress;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.containerOrchestration.doesContainerExist(name);
      } catch (error) {
        if (attempt >= JOB_RUNTIME_LOOKUP_ATTEMPTS) throw error;
        if (attempt === 1) {
          console.error(
            `The container runtime failed to say whether job ${jobAddress} has a runtime, asking again: ${error}`,
          );
        }
        await sleep(JOB_RUNTIME_RETRY_MS);
      }
    }
  }

  /**
   * Whether the job's sidecar runs on an image other than the configured one
   * as the node has it locally (pulled by pullJobRuntimeImage before the job
   * loop): a node updated mid-job meets the sidecar of the version before it.
   * An exited sidecar is not outdated, nor is one whose image or the
   * configured one cannot be read: an image the node does not have is no
   * reason to replace a sidecar that runs.
   */
  public async isJobRuntimeOutdated(jobAddress: string): Promise<boolean> {
    try {
      const [sidecar, image] = await Promise.all([
        this.containerOrchestration
          .getContainer(JOB_RUNTIME_CONTAINER_PREFIX + jobAddress)
          .inspect(),
        this.containerOrchestration
          .getImage(configs().jobRuntime.containerImage)
          .then((image) => image.inspect()),
      ]);
      return sidecar.State.Running && sidecar.Image !== image.Id;
    } catch {
      return false;
    }
  }

  /**
   * Waits for the job's sidecar to exit, and answers its exit code;
   * undefined once it is gone. A wait the runtime drops (its daemon
   * restarting) is waited again. Only the runtime saying there is no such
   * container means gone: one that fails to answer is asked again for as
   * long as it takes, since answering gone would have the node remove a
   * sidecar that may still run. The job's expiry is enforced apart from
   * this, and removing the sidecar ends the wait.
   */
  public async waitForJobRuntime(
    jobAddress: string,
  ): Promise<{ exitCode: number } | undefined> {
    const container = this.containerOrchestration.getContainer(
      JOB_RUNTIME_CONTAINER_PREFIX + jobAddress,
    );
    let failing = false;
    for (;;) {
      let info: Awaited<ReturnType<typeof container.inspect>>;
      try {
        info = await container.inspect();
      } catch (error) {
        if (isNoSuchContainer(error)) return undefined;
        if (!failing) {
          console.error(
            `The container runtime failed to inspect the runtime of job ${jobAddress}, asking again: ${error}`,
          );
        }
        failing = true;
        await sleep(JOB_RUNTIME_RETRY_MS);
        continue;
      }
      failing = false;
      if (!info.State.Running && !info.State.Restarting) {
        return { exitCode: info.State.ExitCode };
      }
      await container
        .wait({ condition: 'not-running' })
        .catch(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
    }
  }

  /** Starts the job's exited sidecar again, as it was. */
  public async restartJobRuntime(jobAddress: string): Promise<void> {
    await this.containerOrchestration
      .getContainer(JOB_RUNTIME_CONTAINER_PREFIX + jobAddress)
      .start();
  }

  /**
   * Removes what job sidecars of this node left behind, the sidecars
   * themselves included, for every job but `liveJob`, which this node still
   * runs. A sidecar stamps its job and this node on everything it starts, so
   * this finds what a sidecar that died never removed, and no other node's.
   */
  public async removeOrphanedJobContainers(liveJob?: string): Promise<void> {
    const node = nodeAddress();
    const containers = await this.containerOrchestration.listContainersByLabels(
      [`${NODE_LABEL}=${node}`],
      { all: true },
    );
    await Promise.allSettled(
      containers
        .filter(({ Labels }) => Labels?.[JOB_LABEL] !== liveJob)
        .map(({ Id }) => this.containerOrchestration.stopAndDeleteContainer(Id)),
    );
  }

  /**
   * Where the job's sidecar serves its job API: its address on the gateway
   * network, which a node on the network and one on the host both reach.
   * Undefined while it is not running. An address is looked up again after
   * a few seconds, since a restarted sidecar may come back with another; a
   * miss is not kept, so a sidecar that is starting is found once it is up.
   */
  public async jobRuntimeUrl(jobAddress: string): Promise<string | undefined> {
    const cached = this.jobRuntimeUrls.get(jobAddress);
    if (cached && Date.now() - cached.at < JOB_RUNTIME_URL_TTL_MS) return cached.url;

    const info = await this.containerOrchestration
      .getContainer(JOB_RUNTIME_CONTAINER_PREFIX + jobAddress)
      .inspect()
      .catch(() => undefined);
    const ip = info?.State?.Running
      ? info.NetworkSettings?.Networks?.NOSANA_GATEWAY?.IPAddress
      : undefined;
    if (!ip) return undefined;

    const url = `http://${ip}:${JOB_RUNTIME_PORT}`;
    this.jobRuntimeUrls.set(jobAddress, { url, at: Date.now() });
    return url;
  }

  /**
   * Pulls the job runtime image, so the next job's sidecar finds it local.
   * Runs before each job loop; a cached image costs no registry round trip.
   */
  /**
   * Pulls the sidecar image `.env` names and records it in the image cache,
   * where the resync between jobs ages out what goes unused, so a bump's
   * predecessor goes the way of any other image.
   */
  public async pullJobRuntimeImage(): Promise<void> {
    const image = configs().jobRuntime.containerImage;
    await this.containerOrchestration.pullImage(image);
    await this.resourceManager.images.setImage(image);
  }

  /**
   * Removes the job's sidecar, then whatever else of the job is left: its
   * frpc, and any operation container a sidecar that died never removed.
   * Then the sidecar's data volume. Throws on failure; what will not go is
   * swept again by the next resync (removeOrphanedJobContainers).
   */
  public async stopJobRuntime(jobAddress: string): Promise<void> {
    this.jobRuntimeUrls.delete(jobAddress);
    const name = JOB_RUNTIME_CONTAINER_PREFIX + jobAddress;
    await this.containerOrchestration.stopAndDeleteContainer(name);

    const leftovers = await this.containerOrchestration.getContainersByLabels(
      [`${JOB_LABEL}=${jobAddress}`],
      { all: true },
    );
    await Promise.all(
      leftovers.map((container) =>
        this.containerOrchestration.stopAndDeleteContainer(container.id),
      ),
    );

    await this.containerOrchestration.deleteVolume(name);
  }

  /**
   * Removes job-runtime-<jobId> volumes left by a job whose stop never ran (the
   * node died mid-job). The volume resync does not know them, and a reaped
   * sidecar container leaves its named volume behind. Runs once, on the first
   * sidecar start after boot. The job starting keeps its volume, to resume
   * from, and a volume still in use fails to delete and is kept for the next
   * boot.
   */
  private async removeOrphanedJobRuntimeVolumes(jobAddress: string): Promise<void> {
    const orphans = (await this.containerOrchestration.listVolumes())
      .map(({ Name }) => Name)
      .filter(
        (name) =>
          name?.startsWith(JOB_RUNTIME_CONTAINER_PREFIX) &&
          name !== JOB_RUNTIME_CONTAINER_PREFIX + jobAddress,
      );
    // One in use or already gone fails to delete, and is left.
    await Promise.allSettled(
      orphans.map((name) => this.containerOrchestration.deleteVolume(name)),
    );
  }

  private hostSocketPath?: Promise<string>;
  /** The runtime socket as a host path, which is what a bind source must be. */
  private resolveHostSocketPath(): Promise<string> {
    return (this.hostSocketPath ??= this.containerOrchestration.resolveHostPath(
      this.containerOrchestration.socketPath,
    ));
  }
}
