import { Options } from 'cli-progress';

/**
 * An image pull's per-layer progress bars. Its calls are what is reported:
 * the logging proxy carries them to the node's log and the job's.
 */
export class MultiProgressBarReporter {
  start(name: string, optProgressBar: Options): void {}

  update(event: {
    status: 'Pulling fs layer' | 'Downloading' | 'Download complete';
    progressDetail: { current: number; total: number };
    id: string;
  }): void { }

  stop(name: string): string {
    return name;
  }

  async completed(): Promise<void> {}
}
