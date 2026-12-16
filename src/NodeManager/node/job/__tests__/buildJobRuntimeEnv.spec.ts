import { describe, expect, it } from 'vitest';

import { buildJobRuntimeEnv } from '../buildJobRuntimeEnv.js';

const source = {
  jobAddress: 'job',
  kind: 'onchain',
  consoleOutput: 'text',
  nodeAddress: 'node',
  network: 'devnet',
  frp: { serverAddr: 'frp', serverPort: 7000, containerImage: 'frpc' },
  resourceManagerImage: 'rm',
  nodeVersion: '1.0.0',
} as const;

describe('buildJobRuntimeEnv', () => {
  it("passes the operator's JOB_RUNTIME_ENV_ settings on, without their prefix", () => {
    const env = buildJobRuntimeEnv(source, { JOB_RUNTIME_ENV_FOO: 'bar', OTHER: 'x' });
    expect(env.FOO).toBe('bar');
    expect(env.OTHER).toBeUndefined();
  });

  it('never lets them replace its own variables', () => {
    expect(buildJobRuntimeEnv(source, { JOB_RUNTIME_ENV_JOB_ADDRESS: 'other' }).JOB_ADDRESS).toBe(
      'job',
    );
  });

  it('forwards rclone image, cache size, and min free space from settings or node env', () => {
    expect(buildJobRuntimeEnv(source, {}).RCLONE_IMAGE).toBeUndefined();
    const fromEnv = buildJobRuntimeEnv(source, {
      RCLONE_IMAGE: 'rclone/rclone:1.68.2',
      RCLONE_CACHE_MAX_SIZE: '20G',
      RCLONE_CACHE_MIN_FREE_SPACE: '25G',
    });
    expect(fromEnv.RCLONE_IMAGE).toBe('rclone/rclone:1.68.2');
    expect(fromEnv.RCLONE_CACHE_MAX_SIZE).toBe('20G');
    expect(fromEnv.RCLONE_CACHE_MIN_FREE_SPACE).toBe('25G');

    const fromSource = buildJobRuntimeEnv(
      {
        ...source,
        rclone: {
          containerImage: 'rclone/rclone:custom',
          cacheMaxSize: '5G',
          minFreeSpace: '15G',
        },
      },
      { RCLONE_IMAGE: 'rclone/rclone:ignored' },
    );
    expect(fromSource.RCLONE_IMAGE).toBe('rclone/rclone:custom');
    expect(fromSource.RCLONE_CACHE_MAX_SIZE).toBe('5G');
    expect(fromSource.RCLONE_CACHE_MIN_FREE_SPACE).toBe('15G');
  });
});
