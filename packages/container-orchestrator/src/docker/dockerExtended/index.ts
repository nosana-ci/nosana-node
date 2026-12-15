import Dockerode from 'dockerode';
import { DockerAuth } from '@nosana/kit';

import { repoTagsContainsImage } from '../utils/repoTagsContainsImage.js';
import type { PullProgress } from '../../hooks.js';

/** A pull nobody watches. */
const silentProgress: PullProgress = {
  start: () => undefined,
  update: () => undefined,
  stop: () => undefined,
};

export class DockerExtended extends Dockerode {
  constructor(
    options: Dockerode.DockerOptions,
    private readonly pullProgress?: () => PullProgress,
  ) {
    super(options);
  }

  async promisePull(
    image: string,
    controller: AbortController,
    authorisation?: DockerAuth,
  ) {
    const multiProgressBarReporter = this.pullProgress?.() ?? silentProgress;

    return await new Promise((resolve, reject): any =>
      this.pull(
        image,
        {},
        (err: any, stream: any) => {
          const destroy = () => {
            stream.destroy();
            reject(
              new Error(
                `Pulling image aborted due to ${controller.signal.reason}`,
              ),
            );
          };

          if (controller.signal.aborted) {
            destroy();
          }

          if (err) {
            reject(err);
            return;
          }

          multiProgressBarReporter.start(`Pulling image ${image}`, {
            format:
              '{status} | {bar} | {layerId} | {value}{format}/{total}{format}',
          });

          const onProgress = (event: {
            status: 'Pulling fs layer' | 'Downloading' | 'Download complete';
            progressDetail: { current: number; total: number };
            id: string;
          }) => {
            multiProgressBarReporter.update(event);
          };

          controller.signal.addEventListener('abort', destroy);

          const onFinished = (err: any, _: any) => {
            multiProgressBarReporter.stop(`Done pulling image ${image}`);
            controller.signal.removeEventListener('abort', destroy);
            if (!err) {
              resolve(true);
              return;
            }
            reject(err);
            return;
          };

          this.modem.followProgress(
            stream,
            (err: any, output: any) => onFinished(err, output),
            onProgress,
          );
        },
        authorisation,
      ),
    );
  }

  async hasImage(image: string): Promise<boolean> {
    const savedImages = await this.listImages();

    return savedImages.some(({ RepoTags, RepoDigests }) =>
      repoTagsContainsImage(image, RepoTags, RepoDigests),
    );
  }
}
