import type { Flow, OperationArgsMap } from '@nosana/kit';

import type { JobResources, VolumeMount } from './ports.js';

/**
 * Collects the names of volumes explicitly declared by legacy
 * `container/create-volume` operations across the current definition and any
 * prior mid-job revisions.
 */
export function collectCreatedVolumeNames(flow: Flow): Set<string> {
  const names = new Set<string>();
  const definitions = [
    ...(flow.revisions ?? []).map((rev) => rev.jobDefinition),
    flow.jobDefinition,
  ];
  for (const definition of definitions) {
    for (const op of definition.ops) {
      if (op.type !== 'container/create-volume') continue;
      const { name } = op.args as OperationArgsMap['container/create-volume'];
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * Resolves `op.args.volumes` into container mounts in their declared order.
 *
 * Volumes declared by a `container/create-volume` operation in the job keep
 * their legacy job-scoped `${flow.id}-${name}` mount (cleaned up at job end).
 * All other named volumes resolve through the node's project-scoped 24h cache.
 */
export async function resolveOperationVolumes(
  args: OperationArgsMap['container/run'],
  flow: Flow,
  resources: Pick<JobResources, 'getSharedVolumes'>,
  controller: AbortController,
): Promise<VolumeMount[]> {
  if (!args.volumes?.length) return [];

  const createdNames = collectCreatedVolumeNames(flow);
  const sharedVolumes = args.volumes.filter((v) => !createdNames.has(v.name));
  const sharedMounts =
    sharedVolumes.length > 0
      ? await resources.getSharedVolumes(sharedVolumes, controller, flow.project)
      : [];

  let sharedIndex = 0;
  const mounts: VolumeMount[] = [];
  for (const volume of args.volumes) {
    if (createdNames.has(volume.name)) {
      mounts.push({
        dest: volume.dest,
        name: `${flow.id}-${volume.name}`,
        readonly: volume.readonly ?? false,
      });
    } else {
      const mount = sharedMounts[sharedIndex++];
      if (mount) mounts.push(mount);
    }
  }
  return mounts;
}
