import { describe, expect, it } from 'vitest';

import { buildBindArgs, buildUnbindArgs, volumeInSidecar } from '../volumeBindCommand.js';

const target = { opId: 'trainer', target: '/home/data', readonly: false };
const JOB = { pid: 4321, containerId: 'job-container' };
const volume = volumeInSidecar({ pid: 88, containerId: 'sidecar-container' });
const RESERVED = ['--reserved', '/proc', '--reserved', '/sys', '--reserved', '/dev'];

describe('volumeInSidecar', () => {
  it("is the sidecar's FUSE mount, the same for every volume and op", () => {
    expect(volume).toEqual({
      sidecar: { pid: 88, containerId: 'sidecar-container' },
      path: '/mnt/rclone/data',
    });
  });
});

describe('buildBindArgs', () => {
  it("names the reserved roots, the job's process and container, the target, and the volume's process, container and path", () => {
    expect(buildBindArgs(JOB, target, volume)).toEqual([
      'bind',
      ...RESERVED,
      '4321:job-container',
      '/home/data',
      '88:sidecar-container',
      '/mnt/rclone/data',
    ]);
  });

  it('asks for a read-only bind for a read-only op', () => {
    expect(buildBindArgs(JOB, { ...target, readonly: true }, volume)).toEqual([
      'bind',
      '--readonly',
      ...RESERVED,
      '4321:job-container',
      '/home/data',
      '88:sidecar-container',
      '/mnt/rclone/data',
    ]);
  });
});

describe('buildUnbindArgs', () => {
  it('names the volume, so only its mount is removed', () => {
    expect(buildUnbindArgs(JOB, { ...target, readonly: true }, volume)).toEqual([
      'unbind',
      '4321:job-container',
      '/home/data',
      '88:sidecar-container',
      '/mnt/rclone/data',
    ]);
  });

  it('names no volume once its sidecar is gone', () => {
    expect(buildUnbindArgs(JOB, target, undefined)).toEqual(['unbind', '4321:job-container', '/home/data']);
  });
});
