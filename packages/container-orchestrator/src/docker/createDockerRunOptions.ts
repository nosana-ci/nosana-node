import os from 'node:os';

import { ContainerCreateOptions, HostConfig } from "dockerode";
import type { RestartPolicy } from '@nosana/types';
import { RunContainerArgs } from "../interface.js";

function parseRestartPolicy(restart_policy: RestartPolicy | '' | undefined) {
  if (typeof restart_policy === 'string') {
    return restart_policy ? { Name: restart_policy, MaximumRetryCount: 0 } : undefined;
  }
  if (typeof restart_policy === 'object' && 'policy' in restart_policy) {
    return {
      Name: restart_policy.policy,
      MaximumRetryCount: restart_policy.restart_tries || 0,
    };
  }
  return undefined;
}

export function createDockerRunOptions(
  image: string,
  {
    name,
    cmd,
    gpu,
    volumes,
    env,
    work_dir,
    entrypoint,
    aliases,
    restart_policy,
    runtime,
    bind_network_to_container,
    labels,
    security,
    user,
    group_add,
    shm_size,
  }: RunContainerArgs,
  gpuOption: string,
): ContainerCreateOptions {
  const devices = [];

  if (gpu) {
    devices.push({
      ...(gpuOption === 'all'
        ? { Count: -1 }
        : { DeviceIDs: gpuOption.split(',') }),
      Driver: 'nvidia',
      Capabilities: [['gpu']],
    })
  };


  return {
    name: name,
    Hostname: '',
    User: user ?? '',
    AttachStdin: false,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    OpenStdin: false,
    StdinOnce: false,
    Env: Object.entries(env ?? {}).map(([key, value]) => `${key}=${value.toString()}`),
    Cmd: cmd,
    Image: image,
    WorkingDir: work_dir,
    Entrypoint: entrypoint,
    Labels: labels,
    ...(!bind_network_to_container ? {
      NetworkingConfig: {
        EndpointsConfig: {
          NOSANA_GATEWAY: aliases ? { Aliases: aliases } : {},
        },
      }
    } : {}),
    HostConfig: {
      ...(!bind_network_to_container ? {
        ExtraHosts: [
          'host.docker.internal:8.8.8.8',
          'host.containers.internal:8.8.8.8',
        ]
      } : {}),
      Mounts: volumes?.map(({ dest, name, readonly, type, propagation }) => ({
        Target: dest,
        Source: name,
        Type: type ?? 'volume',
        ReadOnly: readonly || false,
        ...(type === 'bind' && propagation
          ? { BindOptions: { Propagation: propagation } }
          : {}),
      })),
      NetworkMode: bind_network_to_container ? bind_network_to_container : 'bridge',
      DeviceRequests: devices,
      ...(runtime === 'SEV-SNP' || runtime === 'SEV-GUEST' ? {
        Devices: [
          {
            PathOnHost: '/dev/sev-guest',
            PathInContainer: '/dev/sev-guest',
            CgroupPermissions: 'r'
          }
        ]
      } : {}),
      RestartPolicy: parseRestartPolicy(restart_policy),
      ...(runtime === 'SEV-SNP' ? { Runtime: runtime } : {}),
      ...dockerSecurityOptions(security),
      // MemorySwap is memory plus swap: equal to Memory, it leaves no swap.
      ...(security?.noSwap
        ? { Memory: os.totalmem(), MemorySwap: os.totalmem() }
        : {}),
      ...(group_add ? { GroupAdd: group_add } : {}),
      ...(shm_size ? { ShmSize: shm_size } : {}),
    },
  };
}

/** The HostConfig fields for what `security` asks, and none for what it leaves out. */
function dockerSecurityOptions(security: RunContainerArgs['security']): HostConfig {
  const securityOpt = [
    ...(security?.noNewPrivileges ? ['no-new-privileges'] : []),
    ...(security?.unconfined ? ['apparmor=unconfined', 'label=disable'] : []),
    ...(security?.seccomp ? [`seccomp=${security.seccomp.profile}`] : []),
  ];
  return {
    ...(security?.capDrop ? { CapDrop: security.capDrop } : {}),
    ...(security?.capAdd ? { CapAdd: security.capAdd } : {}),
    ...(security?.pidsLimit ? { PidsLimit: security.pidsLimit } : {}),
    ...(security?.hostPid ? { PidMode: 'host' } : {}),
    ...(securityOpt.length > 0 ? { SecurityOpt: securityOpt } : {}),
  };
}
