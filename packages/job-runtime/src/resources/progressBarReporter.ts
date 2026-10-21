import { Options, Preset } from 'cli-progress';

/**
 * A resource download's progress bar. Its calls are what is reported: the
 * logging proxy carries them to the node's log and the job's.
 */
export class ProgressBarReporter {
  async start(
    name: string,
    optProgressBar: Options,
    total: number,
    startValue: number,
    payload?: object,
    progressBarPreset?: Preset,
  ): Promise<void> {}

  async update(current: number, payload?: object): Promise<void> {}

  async stop(name: string): Promise<string> {
    return name;
  }

  async completed(): Promise<void> {}
}
