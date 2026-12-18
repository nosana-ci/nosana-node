import os from 'node:os';

import { describe, it, expect } from 'vitest';

import { createDockerRunOptions } from '../createDockerRunOptions.js';

const sevGuestDevice = {
  PathOnHost: '/dev/sev-guest',
  PathInContainer: '/dev/sev-guest',
  CgroupPermissions: 'r',
};

describe('createDockerRunOptions', () => {
  it('mounts /dev/sev-guest and sets the custom runtime for SEV-SNP', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      { name: 'test', runtime: 'SEV-SNP' },
      'all',
    );
    expect(options.HostConfig?.Devices).toEqual([sevGuestDevice]);
    expect(options.HostConfig?.Runtime).toBe('SEV-SNP');
  });

  it('mounts /dev/sev-guest without a custom runtime for SEV-GUEST', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      { name: 'test', runtime: 'SEV-GUEST' },
      'all',
    );
    expect(options.HostConfig?.Devices).toEqual([sevGuestDevice]);
    expect(options.HostConfig?.Runtime).toBeUndefined();
  });

  it('sets neither device nor runtime when no TEE runtime is given', () => {
    const options = createDockerRunOptions('ubuntu', { name: 'test' }, 'all');
    expect(options.HostConfig?.Devices).toBeUndefined();
    expect(options.HostConfig?.Runtime).toBeUndefined();
  });

  it('runs as the given user with the given supplementary groups', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      { name: 'test', user: '0:0', group_add: ['999'] },
      'all',
    );
    expect(options.User).toBe('0:0');
    expect(options.HostConfig?.GroupAdd).toEqual(['999']);
  });

  it("runs as the image's user with no extra groups by default", () => {
    const options = createDockerRunOptions('ubuntu', { name: 'test' }, 'all');
    expect(options.User).toBe('');
    expect(options.HostConfig).not.toHaveProperty('GroupAdd');
  });

  it('passes a seccomp profile inline, beside no-new-privileges', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      {
        name: 'test',
        security: {
          noNewPrivileges: true,
          seccomp: { profile: '{"syscalls":[]}', path: '/unused' },
        },
      },
      'all',
    );
    expect(options.HostConfig?.SecurityOpt).toEqual([
      'no-new-privileges',
      'seccomp={"syscalls":[]}',
    ]);
  });

  it('sets the /dev/shm size when given', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      { name: 'test', shm_size: 8 * 1024 ** 3 },
      'all',
    );
    expect(options.HostConfig?.ShmSize).toBe(8 * 1024 ** 3);
    expect(
      createDockerRunOptions('ubuntu', { name: 'test' }, 'all').HostConfig,
    ).not.toHaveProperty('ShmSize');
  });

  it('sets no-new-privileges when asked', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      { name: 'test', security: { noNewPrivileges: true } },
      'all',
    );
    expect(options.HostConfig?.SecurityOpt).toEqual(['no-new-privileges']);
    expect(
      createDockerRunOptions('ubuntu', { name: 'test' }, 'all').HostConfig,
    ).not.toHaveProperty('SecurityOpt');
  });

  it('adds capabilities, the host PID namespace and no confinement when asked', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      {
        name: 'test',
        security: {
          capDrop: ['ALL'],
          capAdd: ['SYS_ADMIN'],
          hostPid: true,
          unconfined: true,
          noNewPrivileges: true,
        },
      },
      'all',
    );
    expect(options.HostConfig).toMatchObject({
      CapDrop: ['ALL'],
      CapAdd: ['SYS_ADMIN'],
      PidMode: 'host',
      SecurityOpt: ['no-new-privileges', 'apparmor=unconfined', 'label=disable'],
    });
    const defaults = createDockerRunOptions('ubuntu', { name: 'test' }, 'all').HostConfig;
    expect(defaults).not.toHaveProperty('CapAdd');
    expect(defaults).not.toHaveProperty('PidMode');
  });

  it('keeps the container out of swap when asked: memory and memory+swap both the host RAM', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      { name: 'test', security: { noSwap: true } },
      'all',
    );
    expect(options.HostConfig?.Memory).toBe(os.totalmem());
    expect(options.HostConfig?.MemorySwap).toBe(os.totalmem());
  });

  it('sets no memory limits otherwise', () => {
    const options = createDockerRunOptions('ubuntu', { name: 'test' }, 'all');
    expect(options.HostConfig).not.toHaveProperty('Memory');
    expect(options.HostConfig).not.toHaveProperty('MemorySwap');
  });

  it('sets BindOptions propagation for bind mounts when specified', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      {
        name: 'test',
        volumes: [
          {
            type: 'bind',
            name: '/host/mnt',
            dest: '/workspace',
            readonly: true,
            propagation: 'rslave',
          },
          {
            type: 'volume',
            name: 'named-vol',
            dest: '/data',
            propagation: 'rslave',
          },
        ],
      },
      'all',
    );
    expect(options.HostConfig?.Mounts).toEqual([
      {
        Target: '/workspace',
        Source: '/host/mnt',
        Type: 'bind',
        ReadOnly: true,
        BindOptions: { Propagation: 'rslave' },
      },
      {
        Target: '/data',
        Source: 'named-vol',
        Type: 'volume',
        ReadOnly: false,
      },
    ]);
  });
});
