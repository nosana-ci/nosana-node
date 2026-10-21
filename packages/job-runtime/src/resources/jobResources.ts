import type { Resource } from '@nosana/sdk/dist/types/resources.js';
import { createLoggingProxy } from '@nosana/common';
import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { JobResources, VolumeMount } from '../provider/ports.js';
import type { FlowStore } from '../store/FlowStore.js';
import { createResourceName } from './helpers/createResourceName.js';
import { isAuthGatedResource } from './helpers/isAuthGatedResource.js';
import type { ImageCache } from './ImageCache.js';
import { ResourceDownloadError, type VolumeCache } from './VolumeCache.js';

/**
 * An operation's remote resources as volumes. Logged as the node's
 * ResourceManager was, which is what the job log's download lines read.
 */
class ResourceVolumes {
  constructor(private readonly volumes: VolumeCache) {}

  async getResourceVolumes(
    resources: Resource[],
    controller: AbortController,
    project?: string,
  ): Promise<VolumeMount[]> {
    const mounts: VolumeMount[] = [];

    for (const resource of resources) {
      const allowWrite = resource.type === 'S3' && !!resource.allowWrite;

      // A writable mount can leave the job's bytes behind, and an auth-gated
      // remote is private to the credentials that fetched it; either way the
      // volume must be locked to this project rather than shared, so a different
      // project pulls its own clean copy with its own credentials.
      const lockToProject = allowWrite || isAuthGatedResource(resource);

      // Locks the resource to this project (claiming the shared copy if one
      // exists) so its volume is never reused across projects. Unlocked
      // resources resolve to the shared key, untouched — unless this project
      // already holds a claim, which is reused for every later job.
      const resourceKey = this.volumes.resolveResourceKey(resource, project, lockToProject);

      // A project-scoped key must keep carrying its project so a read-only
      // reuse does not clear the claim; the shared key carries none. The key
      // itself is the source of truth here, not this job's lock state.
      const claimedForProject = resourceKey !== createResourceName(resource);

      await this.volumes.createRemoteVolume(
        resource,
        controller,
        resourceKey,
        claimedForProject ? project : undefined,
      );
      if ((await this.volumes.hasVolume(resource, resourceKey)) === false) {
        throw new Error(`Missing required resource ${createResourceName(resource)}.`);
      }

      mounts.push({
        dest:
          resource.type === 'Ollama'
            ? resource.target === undefined
              ? '/root/.ollama/models'
              : resource.target
            : resource.target,
        // There since hasVolume found it.
        name: (await this.volumes.getVolume(resource, resourceKey))!,
        readonly: !allowWrite,
      });
    }
    return mounts;
  }
}

/**
 * A job's images and remote resources, out of the cache shared by every job
 * on the host: pulled and downloaded here, recorded in `images` and
 * `volumes`' records. A failed download's reasons are written to the op's
 * records as op errors.
 */
export function createJobResources(
  containerOrchestration: ContainerOrchestrationInterface,
  images: ImageCache,
  volumes: VolumeCache,
  store: Pick<FlowStore, 'updateOpStateError'>,
): JobResources {
  const resourceVolumes = createLoggingProxy(new ResourceVolumes(volumes), 'ResourceManager');

  const pullImage: JobResources['pullImage'] = async (
    image,
    { auth, controller, project } = {},
  ) => {
    // Force a re-pull when a private image is owned by a different project,
    // so this job must re-authenticate against the registry (reusing cached
    // layers) instead of reusing a copy it is not entitled to. The owning
    // project and public images reuse the cache with no pull.
    await containerOrchestration.pullImage(
      image,
      auth,
      controller,
      images.requiresReauth(image, project),
    );

    // Record the image, tagging it private and owned by this project when it
    // came from an auth-gated registry, so a later job from another project
    // is forced to re-authenticate rather than reuse the cache.
    await images.setImage(image, !!auth, auth ? project : undefined);
  };

  return {
    pullImage,
    async getResourceVolumes(resources, controller, job, project) {
      await pullImage(volumes.resourceManagerImage, { controller });

      try {
        return await resourceVolumes.getResourceVolumes(resources, controller, project);
      } catch (error) {
        if (error instanceof ResourceDownloadError) {
          for (const message of error.reported) {
            store.updateOpStateError(job.id, job.opIndex, {
              event: 'resource-error',
              message,
            });
          }
        }
        throw error;
      }
    },
  };
}
