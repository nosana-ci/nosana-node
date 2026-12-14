import type { JobDefinition, OperationArgsMap, Resource } from '@nosana/kit';

import { createResourceName } from '../helpers/createResourceName.js';

export interface ProtectedJobResourcesOptions {
  project?: string;
  infraImages?: Iterable<string>;
  activeVolumes?: Iterable<string>;
}

function addResourceKeys(
  target: Set<string>,
  resources: unknown,
  project?: string,
): void {
  if (!Array.isArray(resources)) return;
  for (const entry of resources) {
    if (!entry || typeof entry !== 'object' || !('type' in entry)) continue;
    try {
      const key = createResourceName(entry as Resource);
      if (!key) continue;
      target.add(key);
      if (project) target.add(`${key}::${project}`);
    } catch {
      // Uninterpolated or malformed resource entries are skipped cleanly.
    }
  }
}

/**
 * Collects the images and volume keys that must not be evicted while a job's
 * current revision is active: infrastructure images, every image and remote
 * resource referenced by the active definition, and any volume currently being
 * downloaded.
 */
export function collectProtectedJobResources(
  definition: JobDefinition | undefined,
  options: ProtectedJobResourcesOptions = {},
): { images: Set<string>; volumes: Set<string> } {
  const images = new Set<string>(options.infraImages);
  const volumes = new Set<string>(options.activeVolumes);

  if (!definition) return { images, volumes };

  if (definition.global?.image) {
    images.add(definition.global.image);
  }

  for (const op of definition.ops ?? []) {
    if (op.type !== 'container/run') continue;
    const args = op.args as OperationArgsMap['container/run'];
    if (typeof args.image === 'string' && args.image) {
      images.add(args.image);
    }
    if (args.trusted_execution_env) {
      images.add('busybox');
    }
    addResourceKeys(volumes, args.resources, options.project);
  }

  return { images, volumes };
}
