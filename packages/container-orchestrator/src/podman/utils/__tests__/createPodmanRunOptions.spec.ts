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

  it('shares the host pid namespace when pid_mode is host', () => {
    const options = createPodmanRunOptions(
      'ubuntu',
      { name: 'test', pid_mode: 'host' },
      'all',
    );
    expect(options).toHaveProperty('pidns', { nsmode: 'host' });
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

  it('sets no pid namespace by default', () => {
    const options = createPodmanRunOptions('ubuntu', { name: 'test' }, 'all');
    expect(options).not.toHaveProperty('pidns');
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
});
