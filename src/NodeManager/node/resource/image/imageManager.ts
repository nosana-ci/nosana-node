import { DockerAuth } from '@nosana/sdk';

import { applyLoggingProxyToClass } from '../../../monitoring/proxy/loggingProxy.js';
import { ContainerOrchestrationInterface } from '../../../provider/containerOrchestration/interface.js';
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

export class ImageManager {
  private fetched: boolean = false;
  private market_required_images: string[] = [];

  constructor(
    private containerOrchestration: ContainerOrchestrationInterface,
    private repository: NodeRepository,
  ) {
    applyLoggingProxyToClass(this);
  }

  public async pullMarketRequiredImages(
    required_images: RequiredImage[],
  ): Promise<void> {
    this.fetched = true;
    this.market_required_images = required_images.map(({ name }) => name);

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
        this.market_required_images.includes(image)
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

  /**
   * Whether a job for `project` must re-authenticate before it may use this
   * image, rather than reuse the cached copy. True only for a private image the
   * node last pulled for a *different* project: the daemon holds one copy per
   * image reference, so the caller forces a pull, which re-verifies this
   * project's credentials against the registry (reusing cached layers) and
   * denies a job that cannot authenticate.
   *
   * The project that already owns the cached image, a public image, and a
   * market-required image (shared across the market by design) all reuse the
   * cache with no registry round-trip.
   */
  public requiresReauth(image: string, project?: string): boolean {
    if (this.market_required_images.includes(image)) return false;

    const entry = this.repository.getImageResource(image);
    return !!entry?.isPrivate && entry.project !== project;
  }

  public async setImage(
    image: string,
    isPrivate = false,
    project?: string,
  ): Promise<void> {
    const imageObj = this.repository.getImageResource(image);
    this.repository.updateImageResource(image, {
      lastUsed: new Date(),
      usage: imageObj?.usage + 1 || 1,
      // Never downgrade a known-private image to public — a later reuse by its
      // owner arrives without credentials — and keep the owning project when
      // this pull did not re-establish one. A different project claims the image
      // only by passing its own project after a successful credentialed pull.
      isPrivate: isPrivate || !!imageObj?.isPrivate,
      project: project ?? imageObj?.project,
    });
  }
}
