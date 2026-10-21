import type { ContainerOrchestrationInterface } from '@nosana/container-orchestrator';

import type { ResourceRecords } from './records.js';

/**
 * What a job does with the image cache: whether a cached copy may be reused,
 * and the record of what it pulled. The node's ImageManager holds one, and
 * adds the market's images and the cache's upkeep around it.
 */
export class ImageCache {
  constructor(
    protected containerOrchestration: ContainerOrchestrationInterface,
    protected repository: ResourceRecords,
    protected market_required_images: string[] = [],
  ) {}

  /** The images the market requires, which every project may reuse. */
  get marketImages(): readonly string[] {
    return this.market_required_images;
  }

  /**
   * Takes the images the market requires. The node learns them only once it
   * has fetched the market's resources, after the cache was built; a job's
   * cache is built with them instead.
   */
  public setMarketImages(images: readonly string[]): void {
    this.market_required_images = [...images];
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
      usage: (imageObj?.usage ?? 0) + 1,
      // Never downgrade a known-private image to public — a later reuse by its
      // owner arrives without credentials — and keep the owning project when
      // this pull did not re-establish one. A different project claims the image
      // only by passing its own project after a successful credentialed pull.
      isPrivate: isPrivate || !!imageObj?.isPrivate,
      project: project ?? imageObj?.project,
    });
  }
}
