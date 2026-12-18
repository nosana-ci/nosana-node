import os from 'node:os';

import type { RestartPolicy } from '@nosana/types';

import { ifStringCastToArray } from '../../utils/ifStringCastToArray.js';

import type { RunContainerArgs } from '../../interface.js';

// These extra types are required because interface.ts
function parseRestartPolicy(restart_policy: RestartPolicy | '' | undefined) {
  if (typeof restart_policy === 'string') {
    return {
      restart_policy:
        restart_policy === 'always' ? 'unless-stopped' : restart_policy,
    };
  }
  if (typeof restart_policy === 'object' && 'policy' in restart_policy) {
    return {
      restart_policy: restart_policy.policy,
      ...(restart_policy.restart_tries
        ? { restart_tries: restart_policy.restart_tries }
        : {}),
    };
  }
  return {};
}

/**
 * Takes image and args and return podman run options
 * @param image
 * @param args
 * @param gpu
 * @returns
 */
export function createPodmanRunOptions(
  image: string,
  args: RunContainerArgs,
  gpuOption: string,
) {
  const {
    name,
    cmd,
    gpu,
    volumes,
    env,
    aliases,
    work_dir,
    entrypoint,
    restart_policy,
    labels,
    security,
    runtime,
    user,
    group_add,
    shm_size,
  } = args;

  const devices = gpu
    ? gpuOption === 'all'
      ? [
        {
          path: 'nvidia.com/gpu=all',
        },
      ]
      : gpuOption.split(',').map((id) => ({ path: `nvidia.com/gpu=${id}` }))
    : [];

  if (runtime === 'SEV-GUEST') {
    devices.push({ path: '/dev/sev-guest' });
  }

  // libpod takes limits under resource_limits; a top-level key is ignored.
  // memory.swap is memory plus swap: equal to the limit, it leaves no swap.
  const resourceLimits = {
    ...(security?.pidsLimit ? { pids: { limit: security.pidsLimit } } : {}),
    ...(security?.noSwap
      ? { memory: { limit: os.totalmem(), swap: os.totalmem() } }
      : {}),
  };

  return {
    image,
    name,
    command: cmd,
    labels,
    volumes: volumes?.filter((v) => v.type !== 'bind').map((v) => {
      return {
        dest: v.dest,
        name: v.name,
        Options: v.readonly ? ['ro'] : [],
      };
    }),
    mounts: volumes?.filter((v) => v.type === 'bind').map((v) => {
      const options = [
        ...(v.readonly ? ['ro'] : []),
        ...(v.propagation ? [v.propagation] : []),
      ];
      return {
        type: 'bind',
        source: v.name,
        destination: v.dest,
        options,
      };
    }),
    ...(entrypoint
      ? { entrypoint: ifStringCastToArray(entrypoint) }
      : undefined),
    env,
    devices,
    ...parseRestartPolicy(restart_policy),
    hostadd: [
      'host.docker.internal:8.8.8.8',
      'host.containers.internal:8.8.8.8',
    ],
    netns: { nsmode: 'bridge' },
    Networks: {
      NOSANA_GATEWAY: aliases ? { aliases } : {},
    },
    create_working_dir: true,
    cgroups_mode: 'enabled',
    work_dir,
    ...podmanSecurityOptions(security),
    ...(Object.keys(resourceLimits).length > 0
      ? { resource_limits: resourceLimits }
      : {}),
    ...(user ? { user } : {}),
    ...(group_add ? { groups: group_add } : {}),
    // nosana/podman's containers.conf defaults ipcns to "host", where libpod
    // refuses a shm size. A private IPC namespace gets its own /dev/shm.
    ...(shm_size ? { shm_size, ipcns: { nsmode: 'private' } } : {}),
  };
}

/** The libpod spec fields for what `security` asks, and none for what it leaves out. */
function podmanSecurityOptions(security: RunContainerArgs['security']) {
  return {
    ...(security?.capDrop ? { cap_drop: security.capDrop } : {}),
    ...(security?.capAdd ? { cap_add: security.capAdd } : {}),
    ...(security?.noNewPrivileges ? { no_new_privileges: true } : {}),
    ...(security?.seccomp ? { seccomp_profile_path: security.seccomp.path } : {}),
    ...(security?.hostPid ? { pidns: { nsmode: 'host' } } : {}),
    ...(security?.unconfined
      ? { apparmor_profile: 'unconfined', selinux_opts: ['disable'] }
      : {}),
  };
}
