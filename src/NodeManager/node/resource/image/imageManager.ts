import type { operations } from '../../../clients/hostManager/schema.js';
import { applyLoggingProxyToClass } from '../../../monitoring/proxy/loggingProxy.js';
import { ContainerOrchestrationInterface } from '../../../provider/containerOrchestration/interface.js';
import { NodeRepository } from '../../../repository/NodeRepository.js';
import { hoursSinceDate } from '../helpers/hoursSunceDate.js';
import { repoTagsContainsImage } from '../helpers/repoTagsContainsImage.js';

type MarketRequiredImage =
  operations['getMarketsByIdRequired-resources']['responses'][200]['content']['application/json']['required_images'][number];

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
    required_images: (MarketRequiredImage | string)[],
  ): Promise<void> {
    const images = required_images.map((image, index): MarketRequiredImage => {
      const entry = typeof image === 'string' ? { name: image } : image;
      if (!entry || typeof entry.name !== 'string' || !entry.name.trim()) {
        throw new Error(
          `Invalid required image at index ${index}: expected a non-empty image name`,
        );
      }
      return entry;
    });

    this.fetched = true;
    this.market_required_images = images.map(({ name }) => name);

    for (const { name, server, username, password } of images) {
      const auth =
        server !== undefined || username !== undefined || password !== undefined
          ? { server, username, password }
          : undefined;

      if (!(await this.containerOrchestration.hasImage(name))) {
        await this.containerOrchestration.pullImage(name, auth);
      }

      if (!this.repository.getImageResource(name)) {
        this.repository.updateImageResource(name, {
          required: true,
          lastUsed: new Date(),
          usage: 1,
          isPrivate: Boolean(username || password),
        });
      }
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
    for (const [image, { lastUsed, required, isPrivate }] of Object.entries(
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

      const hoursSinceLastUsed = hoursSinceDate(new Date(lastUsed));
      if (hoursSinceLastUsed > 24 || isPrivate) {
        await this.containerOrchestration.deleteImage(image);
        this.repository.deleteImageResource(image);
      }
    }
  }

  public async setImage(image: string, isPrivate = false): Promise<void> {
    const imageObj = this.repository.getImageResource(image);
    this.repository.updateImageResource(image, {
      lastUsed: new Date(),
      usage: imageObj?.usage + 1 || 1,
      isPrivate,
    });
  }
}
