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
});
