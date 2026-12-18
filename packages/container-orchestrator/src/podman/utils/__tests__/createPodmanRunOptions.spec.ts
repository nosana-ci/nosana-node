import os from 'node:os';

import { describe, it, expect } from 'vitest';

import { createPodmanRunOptions } from '../createPodmanRunOptions.js';

describe('createPodmanRunOptions', () => {
  it('adds /dev/sev-guest to devices for SEV-GUEST', () => {
    const options = createPodmanRunOptions(
      'ubuntu',
      { name: 'test', runtime: 'SEV-GUEST' },
      'all',
    );
    expect(options.devices).toEqual([{ path: '/dev/sev-guest' }]);
  });

  it('adds no devices without gpu or TEE runtime', () => {
    const options = createPodmanRunOptions('ubuntu', { name: 'test' }, 'all');
    expect(options.devices).toEqual([]);
  });

  it('runs as the given user with the given supplementary groups', () => {
    const options = createPodmanRunOptions(
      'ubuntu',
      { name: 'test', user: '0:0', group_add: ['999'] },
      'all',
    );
    expect(options).toHaveProperty('user', '0:0');
    expect(options).toHaveProperty('groups', ['999']);
  });

  it("runs as the image's user with no extra groups by default", () => {
    const options = createPodmanRunOptions('ubuntu', { name: 'test' }, 'all');
    expect(options).not.toHaveProperty('user');
    expect(options).not.toHaveProperty('groups');
  });

  it('sets the /dev/shm size in a private IPC namespace when given', () => {
    const options = createPodmanRunOptions(
      'ubuntu',
      { name: 'test', shm_size: 8 * 1024 ** 3 },
      'all',
    );
    expect(options).toHaveProperty('shm_size', 8 * 1024 ** 3);
    expect(options).toHaveProperty('ipcns', { nsmode: 'private' });
  });

  it("leaves /dev/shm and the IPC namespace to podman's defaults otherwise", () => {
    const options = createPodmanRunOptions('ubuntu', { name: 'test' }, 'all');
    expect(options).not.toHaveProperty('shm_size');
    expect(options).not.toHaveProperty('ipcns');
  });

  it('points podman at the seccomp profile file', () => {
    const options = createPodmanRunOptions(
      'ubuntu',
      {
        name: 'test',
        security: { seccomp: { profile: '{}', path: '/jobs/x/seccomp.json' } },
      },
      'all',
    );
    expect(options.seccomp_profile_path).toBe('/jobs/x/seccomp.json');
  });

  it('sets no_new_privileges when asked', () => {
    const options = createPodmanRunOptions(
      'ubuntu',
      { name: 'test', security: { noNewPrivileges: true } },
      'all',
    );
    expect(options).toHaveProperty('no_new_privileges', true);
    expect(
      createPodmanRunOptions('ubuntu', { name: 'test' }, 'all'),
    ).not.toHaveProperty('no_new_privileges');
  });

  it('adds capabilities, the host PID namespace and no confinement when asked', () => {
    const options = createPodmanRunOptions(
      'ubuntu',
      {
        name: 'test',
        security: { capDrop: ['ALL'], capAdd: ['SYS_ADMIN'], hostPid: true, unconfined: true },
      },
      'all',
    );
    expect(options).toMatchObject({
      cap_drop: ['ALL'],
      cap_add: ['SYS_ADMIN'],
      pidns: { nsmode: 'host' },
      apparmor_profile: 'unconfined',
      selinux_opts: ['disable'],
    });
    const defaults = createPodmanRunOptions('ubuntu', { name: 'test' }, 'all');
    expect(defaults).not.toHaveProperty('cap_add');
    expect(defaults).not.toHaveProperty('pidns');
    expect(defaults).not.toHaveProperty('apparmor_profile');
  });

  it('keeps the container out of swap when asked: memory and memory+swap both the host RAM', () => {
    const options = createPodmanRunOptions(
      'ubuntu',
      { name: 'test', security: { noSwap: true } },
      'all',
    );
    expect(options).toHaveProperty('resource_limits', {
      memory: { limit: os.totalmem(), swap: os.totalmem() },
    });
  });

  it('sets the pids and memory limits together', () => {
    const options = createPodmanRunOptions(
      'ubuntu',
      { name: 'test', security: { noSwap: true, pidsLimit: 64 } },
      'all',
    );
    expect(options).toHaveProperty('resource_limits', {
      pids: { limit: 64 },
      memory: { limit: os.totalmem(), swap: os.totalmem() },
    });
  });

  it('sets no resource limits otherwise', () => {
    expect(
      createPodmanRunOptions('ubuntu', { name: 'test' }, 'all'),
    ).not.toHaveProperty('resource_limits');
  });
});
