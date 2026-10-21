import { DockerAuth } from '@nosana/sdk';

import { applyLoggingProxyToClass } from '@nosana/common';
import { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';
import { ImageCache } from '@nosana/job-runtime/resources';
import { NodeRepository } from '../../../repository/NodeRepository.js';
import { hoursSinceDate } from '../helpers/hoursSunceDate.js';
import { repoTagsContainsImage } from '../helpers/repoTagsContainsImage.js';

/**
 * An image the market requires, and the registry credentials it takes to pull
 * it. Public images carry none.
 */
export type RequiredImage = {
  name: string;
  auth?: DockerAuth;
};

/**
 * The node's images: what the market requires, pulled ahead of any job, and
 * the upkeep of the cache (expiry, prune). What a job does with the cache
 * (see ImageCache) runs in its sidecar, on a copy of the records; the node
 * holds an ImageCache of its own on the records themselves.
 */
export class ImageManager {
  private fetched: boolean = false;
  private cache: ImageCache;

  constructor(
    private containerOrchestration: ContainerOrchestrationInterface,
    private repository: NodeRepository,
  ) {
    applyLoggingProxyToClass(this);

    // Built on the logged orchestration and records, so what the cache does is
    // logged once, the same as what this class does.
    this.cache = new ImageCache(this.containerOrchestration, this.repository);
  }

  /** The images the market requires, which every project may reuse. */
  get marketImages(): readonly string[] {
    return this.cache.marketImages;
  }

  /** Records a pull of `image` (see ImageCache.setImage). */
  public setImage(
    image: string,
    isPrivate = false,
    project?: string,
  ): Promise<void> {
    return this.cache.setImage(image, isPrivate, project);
  }

  public async pullMarketRequiredImages(
    required_images: RequiredImage[],
  ): Promise<void> {
    this.fetched = true;
    this.cache.setMarketImages(required_images.map(({ name }) => name));

    for (const { name, auth } of required_images) {
      if (!(await this.containerOrchestration.hasImage(name))) {
        await this.containerOrchestration.pullImage(name, auth);
      }

      // Written whether or not the image is already known: an image a job
      // pulled first has an entry that says nothing about the market requiring
      // it, and `pruneImages` deletes anything not marked required. `isPrivate`
      // carries the same weight it does for a job image — a credentialed image
      // is dropped rather than left cached — and only takes effect once the
      // market stops requiring this one.
      const known = this.repository.getImageResource(name);

      this.repository.updateImageResource(name, {
        required: true,
        isPrivate: !!auth,
        lastUsed: known?.lastUsed ?? new Date(),
        usage: known?.usage ?? 1,
      });
    }
  }

  public async pruneImages(): Promise<void> {
    const cachedImages = await this.containerOrchestration.listImages();

    for (const { Id, RepoTags } of cachedImages) {
      const dbEntry = Object.entries(this.repository.getImagesResources()).find(
        (img) => (repoTagsContainsImage(img[0], RepoTags) ? img : undefined),
      );

      if (dbEntry && dbEntry[1].required) {
        continue;
      }

      await this.containerOrchestration.deleteImage(Id);

      if (dbEntry) {
        this.repository.deleteImageResource(dbEntry[0]);
      }
    }
  }

  public async resyncImagesDB(): Promise<void> {
    for (const [image, { lastUsed, required }] of Object.entries(
      this.repository.getImagesResources(),
    )) {
      if (!(await this.containerOrchestration.hasImage(image))) {
        this.repository.deleteImageResource(image);
        continue;
      }

      if (
        (!this.fetched && required) ||
        this.marketImages.includes(image)
      ) {
        continue;
      }

      // A private image is kept cached like any other and ages out on the same
      // unused rule: cross-project reuse is gated at pull time by `project`
      // (see requiresReauth), so it no longer has to be dropped on sight.
      const hoursSinceLastUsed = hoursSinceDate(new Date(lastUsed));
      if (hoursSinceLastUsed > 24) {
        await this.containerOrchestration.deleteImage(image);
        this.repository.deleteImageResource(image);
      }
    }
  }
}
