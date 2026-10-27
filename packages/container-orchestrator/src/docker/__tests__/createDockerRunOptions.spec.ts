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

  it('shares the host pid namespace when pid_mode is host', () => {
    const options = createDockerRunOptions(
      'ubuntu',
      { name: 'test', pid_mode: 'host' },
      'all',
    );
    expect(options.HostConfig?.PidMode).toBe('host');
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

  it('sets no pid mode by default', () => {
    const options = createDockerRunOptions('ubuntu', { name: 'test' }, 'all');
    expect(options.HostConfig).not.toHaveProperty('PidMode');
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
});
