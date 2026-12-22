import { configs } from '../configs/configs.js';
import { ResourceManager } from '../node/resource/resourceManager.js';
import { signFrpToken } from '../sdk/index.js';
import { applyLoggingProxyToClass } from '@nosana/common';
import {
  ContainerOrchestrationInterface,
  RunContainerArgs,
} from '@nosana/container-orchestrator';

/**
 * The node's own containers: its API proxy. Each job's runtime is the job
 * runtime environment's (see ContainerJobRuntime).
 */
export class Provider {
  private readonly frpcImage = configs().frp.containerImage;
  private proxyStartupAbortController: AbortController | undefined = undefined;
  constructor(
    public containerOrchestration: ContainerOrchestrationInterface,
    readonly resourceManager: ResourceManager,
    /**
     * Whether the API proxy container requests a GPU, which managed mode
     * uses. Only a node that runs its jobs in containers can: a `--vm`/`--cvm`
     * node passes its GPUs to the guest, so the host container has none and
     * asking for one would stop the proxy, and so the node's API, from
     * starting.
     */
    private readonly apiProxyRequestsGpu: boolean = false,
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

      const apiProxyArgs = await this.apiProxyContainerArgs(
        address,
        port,
        networkName,
      );

      if (!doesFrpcExist) {
        await this.containerOrchestration.runFlowContainer(
          this.frpcImage,
          apiProxyArgs,
        );
      } else {
        const hasFrpcExited =
          await this.containerOrchestration.isContainerExited(frpc_name);

        if (hasFrpcExited) {
          await this.containerOrchestration.stopAndDeleteContainer(frpc_name);

          await this.containerOrchestration.runFlowContainer(
            this.frpcImage,
            apiProxyArgs,
          );
        }
      }
    } catch (error) {
      throw error;
    }
    this.proxyStartupAbortController = undefined;
    return true;
  }

  /**
   * The node's persistent API proxy container (`frpc-api-<address>`): frpc in
   * managed mode (see the frpc image's `APP_MODE`). It requests a GPU only
   * where a host container can use one (see `apiProxyRequestsGpu`). A resync
   * between jobs must leave it running, so it is not tracked as a job
   * container.
   */
  private async apiProxyContainerArgs(
    address: string,
    port: string,
    networkName: string,
  ): Promise<RunContainerArgs> {
    return {
      name: 'frpc-api-' + address,
      track: false,
      cmd: ['-c', '/etc/frp/frpc.toml'],
      gpu: this.apiProxyRequestsGpu,
      networks: { [networkName]: {} },
      requires_network_mode: true,
      restart_policy: 'on-failure',
      env: {
        APP_MODE: 'managed',
        FRP_SERVER_ADDR: configs().frp.serverAddr,
        FRP_SERVER_PORT: configs().frp.serverPort.toString(),
        FRP_PROXIES: JSON.stringify(this.generateApiFrpcProxies(address, port)),
        FRP_USER: address,
        FRP_TOKEN: await signFrpToken(address),
      },
      volumes: [
        {
          name: `frpc-${address}-logs`,
          dest: '/data',
        },
      ],
    };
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
}
