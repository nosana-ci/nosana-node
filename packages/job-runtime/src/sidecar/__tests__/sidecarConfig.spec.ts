import { describe, expect, it } from 'vitest';

import { readSidecarConfig } from '../sidecar.js';

describe('readSidecarConfig', () => {
  it('applies the defaults', () => {
    expect(readSidecarConfig({ JOB_ADDRESS: 'job' })).toEqual({
      jobAddress: 'job',
      network: 'mainnet',
      rpcUrl: undefined,
      nodeAddress: undefined,
      dockerSocket: '/var/run/docker.sock',
      port: 8080,
      dataDir: '/nosana-job-runtime',
    });
  });

  it('reads every setting', () => {
    expect(
      readSidecarConfig({
        JOB_ADDRESS: 'job',
        NOSANA_NETWORK: 'devnet',
        SOLANA_RPC: 'https://rpc',
        NODE_ADDRESS: 'node',
        DOCKER_SOCKET: '/run/docker.sock',
        JOB_RUNTIME_PORT: '9000',
        JOB_RUNTIME_DATA_DIR: '/data',
      }),
    ).toEqual({
      jobAddress: 'job',
      network: 'devnet',
      rpcUrl: 'https://rpc',
      nodeAddress: 'node',
      dockerSocket: '/run/docker.sock',
      port: 9000,
      dataDir: '/data',
    });
  });

  it('refuses a missing job, an unknown network and a bad port', () => {
    expect(() => readSidecarConfig({})).toThrow('JOB_ADDRESS');
    expect(() =>
      readSidecarConfig({ JOB_ADDRESS: 'job', NOSANA_NETWORK: 'testnet' }),
    ).toThrow('NOSANA_NETWORK');
    expect(() =>
      readSidecarConfig({ JOB_ADDRESS: 'job', JOB_RUNTIME_PORT: 'http' }),
    ).toThrow('JOB_RUNTIME_PORT');
  });
});
