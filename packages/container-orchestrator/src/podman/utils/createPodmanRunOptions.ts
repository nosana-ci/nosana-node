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
      return {
        type: 'bind',
        source: v.name,
        destination: v.dest,
        options: v.readonly ? ['ro'] : [],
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
    ...(security?.capDrop ? { cap_drop: security.capDrop } : {}),
    // libpod takes limits under resource_limits; a top-level key is ignored.
    ...(security?.pidsLimit
      ? { resource_limits: { pids: { limit: security.pidsLimit } } }
      : {}),
    ...(security?.noNewPrivileges ? { no_new_privileges: true } : {}),
    ...(user ? { user } : {}),
    ...(group_add ? { groups: group_add } : {}),
    // nosana/podman's containers.conf defaults ipcns to "host", where libpod
    // refuses a shm size. A private IPC namespace gets its own /dev/shm.
    ...(shm_size ? { shm_size, ipcns: { nsmode: 'private' } } : {}),
  };
}
