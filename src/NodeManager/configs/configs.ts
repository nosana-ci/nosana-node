import { NodeConfigsSingleton } from './NodeConfigs.js';
import { loadConfigurationValue } from '../utils/utils.js';

export type configType = {
  hostManagerBaseUrl: string;
  explorerUrl: string;
  signMessage: string;
  frp: {
    serverAddr: string;
    serverPort: number;
    containerImage: string;
    nodeInternalHostName: string;
  };
  api: {
    port: number;
  };
  jobRuntime: {
    containerImage: string;
  };
  resourceManager: {
    containerImage: string;
  };
  rclone: {
    containerImage: string;
    cacheMaxSize: string;
    minFreeSpace: string;
  };
  vm: {
    /** The golden VM image a `--vm` node boots each job's runtime in; '' when unset. */
    image: string;
  };
  minDiskSpace: number;
  network: 'devnet' | 'mainnet';
};

export const configs = (options?: { [key: string]: any }): configType => {
  const nodeConfigs = NodeConfigsSingleton.getInstance(options);

  return {
    hostManagerBaseUrl: loadConfigurationValue('HOST_MANAGER_BASE_URL'),
    explorerUrl: loadConfigurationValue('EXPLORER_URL'),
    signMessage: loadConfigurationValue('SIGN_MESSAGE'),
    frp: {
      serverAddr: loadConfigurationValue('FRP_SERVER_ADDRESS'),
      serverPort: parseInt(loadConfigurationValue('FRP_SERVER_PORT')),
      containerImage: loadConfigurationValue('FRP_SERVER_IMAGE'),
      nodeInternalHostName: loadConfigurationValue('FRP_NODE_INTERNAL_HOSTNAME', "nosana-node"),
    },
    api: {
      port: parseInt(loadConfigurationValue('API_PORT')),
    },
    jobRuntime: {
      containerImage: loadConfigurationValue('JOB_RUNTIME_IMAGE'),
    },
    resourceManager: {
      containerImage: loadConfigurationValue('RESOURCE_MANAGER_IMAGE'),
    },
    rclone: {
      containerImage: loadConfigurationValue('RCLONE_IMAGE', 'rclone/rclone:1.68.2'),
      cacheMaxSize: loadConfigurationValue('RCLONE_CACHE_MAX_SIZE', '10G'),
      minFreeSpace: loadConfigurationValue(
        'RCLONE_CACHE_MIN_FREE_SPACE',
        `${parseInt(loadConfigurationValue('MIN_DISK_SPACE'))}G`,
      ),
    },
    vm: {
      image: loadConfigurationValue('GOLDEN_VM_IMAGE', ''),
    },
    minDiskSpace: parseInt(loadConfigurationValue('MIN_DISK_SPACE')),
    network: options?.network ?? nodeConfigs.getNetwork(),
  };
};
