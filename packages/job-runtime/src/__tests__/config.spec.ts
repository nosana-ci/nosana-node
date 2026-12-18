import { describe, expect, it } from 'vitest';

import { readJobRuntimeServerConfig } from '../config.js';

/** What the node always passes. */
const REQUIRED = {
  JOB_ADDRESS: 'job',
  NODE_ADDRESS: 'node',
  FRP_SERVER_ADDR: 'frp.example',
  FRP_SERVER_IMAGE: 'nosana/frpc:1',
  RESOURCE_MANAGER_IMAGE: 'nosana/resource-manager:1',
};

describe('readJobRuntimeServerConfig', () => {
  it('applies the defaults', () => {
    expect(readJobRuntimeServerConfig(REQUIRED)).toEqual({
      jobAddress: 'job',
      kind: 'onchain',
      nodeAddress: 'node',
      network: 'mainnet',
      rpcUrl: undefined,
      containerRuntime: 'docker',
      dockerSocket: '/var/run/docker.sock',
      gpu: 'all',
      teeRuntime: undefined,
      frp: {
        serverAddr: 'frp.example',
        serverPort: 7000,
        containerImage: 'nosana/frpc:1',
      },
      resourceManagerImage: 'nosana/resource-manager:1',
      rcloneMount: {
        image:
          'rclone/rclone@sha256:74c51b8817e5431bd6d7ed27cb2a50d8ee78d77f6807b72a41ef6f898845942b',
        cacheMaxSize: '10G',
        minFreeSpace: '5G',
      },
      volumeBinds: false,
      nodeVersion: '0.0.0',
      hostDir: '/nosana-host',
      port: 8080,
      dataDir: '/nosana-job-runtime',
      console: 'text',
    });
  });

  it('reads every setting', () => {
    expect(
      readJobRuntimeServerConfig({
        ...REQUIRED,
        JOB_KIND: 'inline',
        NOSANA_NETWORK: 'devnet',
        SOLANA_RPC: 'https://rpc',
        CONTAINER_RUNTIME: 'podman',
        DOCKER_SOCKET: '/run/podman/podman.sock',
        GPU: '0,1',
        TEE_RUNTIME: 'SEV-GUEST',
        FRP_SERVER_PORT: '7001',
        NOSANA_NODE_VERSION: '1.2.3',
        JOB_RUNTIME_HOST_DIR: '/host',
        JOB_RUNTIME_PORT: '9000',
        JOB_RUNTIME_DATA_DIR: '/data',
        JOB_RUNTIME_CONSOLE: 'entries',
        RCLONE_IMAGE: 'rclone/rclone:custom',
        RCLONE_CACHE_MAX_SIZE: '25G',
        RCLONE_CACHE_MIN_FREE_SPACE: '30G',
        VOLUME_BINDS: 'enabled',
      }),
    ).toEqual({
      jobAddress: 'job',
      kind: 'inline',
      nodeAddress: 'node',
      network: 'devnet',
      rpcUrl: 'https://rpc',
      containerRuntime: 'podman',
      dockerSocket: '/run/podman/podman.sock',
      gpu: '0,1',
      teeRuntime: 'SEV-GUEST',
      frp: {
        serverAddr: 'frp.example',
        serverPort: 7001,
        containerImage: 'nosana/frpc:1',
      },
      resourceManagerImage: 'nosana/resource-manager:1',
      rcloneMount: {
        image: 'rclone/rclone:custom',
        cacheMaxSize: '25G',
        minFreeSpace: '30G',
      },
      volumeBinds: true,
      nodeVersion: '1.2.3',
      hostDir: '/host',
      port: 9000,
      dataDir: '/data',
      console: 'entries',
    });
  });

  it('refuses a missing job, node or image setting, an unknown network, runtime or port', () => {
    expect(() => readJobRuntimeServerConfig({})).toThrow('JOB_ADDRESS');
    expect(() =>
      readJobRuntimeServerConfig({ ...REQUIRED, NODE_ADDRESS: '' }),
    ).toThrow('NODE_ADDRESS');
    expect(() =>
      readJobRuntimeServerConfig({ ...REQUIRED, RESOURCE_MANAGER_IMAGE: undefined }),
    ).toThrow('RESOURCE_MANAGER_IMAGE');
    expect(() =>
      readJobRuntimeServerConfig({ ...REQUIRED, FRP_SERVER_ADDR: '' }),
    ).toThrow('FRP_SERVER_ADDR');
    expect(() =>
      readJobRuntimeServerConfig({ ...REQUIRED, FRP_SERVER_IMAGE: undefined }),
    ).toThrow('FRP_SERVER_IMAGE');
    expect(() =>
      readJobRuntimeServerConfig({ ...REQUIRED, JOB_KIND: 'local' }),
    ).toThrow('JOB_KIND');
    expect(() =>
      readJobRuntimeServerConfig({ ...REQUIRED, NOSANA_NETWORK: 'testnet' }),
    ).toThrow('NOSANA_NETWORK');
    expect(() =>
      readJobRuntimeServerConfig({ ...REQUIRED, CONTAINER_RUNTIME: 'containerd' }),
    ).toThrow('CONTAINER_RUNTIME');
    expect(() =>
      readJobRuntimeServerConfig({ ...REQUIRED, JOB_RUNTIME_PORT: 'http' }),
    ).toThrow('JOB_RUNTIME_PORT');
    expect(() =>
      readJobRuntimeServerConfig({ ...REQUIRED, JOB_RUNTIME_CONSOLE: 'json' }),
    ).toThrow('JOB_RUNTIME_CONSOLE');
  });
});
