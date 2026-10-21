import { Job, Run, Client as SDK } from '@nosana/sdk';
import { ipfsHashToSolBytesArray } from '@nosana/ipfs';
import chalk from 'chalk';

/**
 * Whether a submit failed because the run is already closed onchain: there is
 * nothing left to submit, and nothing to retry.
 */
export function isRunClosedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return (
    message.includes('AccountNotInitialized') ||
    message.includes('The program expected this account to be already initialized') ||
    message.includes('Account does not exist or has no data')
  );
}

export class JobRegistry {
  private static instance: JobRegistry;
  private registry = new Map<string, Job>();
  private runs = new Map<string, Run>();

  private constructor() {}

  public static getInstance(): JobRegistry {
    if (!JobRegistry.instance) {
      JobRegistry.instance = new JobRegistry();
    }
    return JobRegistry.instance;
  }

  public register(jobId: string, run: Run, job: Job) {
    this.registry.set(jobId, job);
    this.runs.set(jobId, run);
  }

  public get(jobId: string): Job | undefined {
    return this.registry.get(jobId);
  }

  public remove(jobId: string) {
    this.registry.delete(jobId);
    this.runs.delete(jobId);
  }

  public has(jobId: string): boolean {
    return this.registry.has(jobId);
  }

  public size(): number {
    return this.registry.size;
  }

  private getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }

    return String(error);
  }

  private logCleanupError(jobId: string, error: unknown): void {
    if (isRunClosedError(error)) {
      console.warn(
        chalk.yellow(
          `Skipping cleanup result submission for stale job ${jobId}: run is already closed on-chain.`,
        ),
      );
      return;
    }

    console.warn(
      chalk.yellow(
        `Cleanup could not submit result for job ${jobId}: ${this.getErrorMessage(error)}`,
      ),
    );
  }

  /**
   * Submits each registered job's result as the node stops. `resultHash`
   * gives the pinned result of a job.
   */
  public async stop(
    sdk: SDK,
    resultHash: (jobId: string) => Promise<string>,
  ): Promise<void> {
    const stopPromises: Promise<{
      jobId: string;
      status: 'submitted' | 'stale' | 'retryable-error';
      error?: unknown;
    }>[] = [];

    for (const [jobId, job] of this.registry.entries()) {
      const promise = (async () => {
        try {
          const bytesArray = ipfsHashToSolBytesArray(await resultHash(jobId));

          await sdk.jobs.submitResult(
            bytesArray,
            this.runs.get(jobId) as Run,
            job.market,
          );
          this.remove(jobId);
          return { jobId, status: 'submitted' as const };
        } catch (error) {
          if (isRunClosedError(error)) {
            this.remove(jobId);
            return { jobId, status: 'stale' as const, error };
          }

          return { jobId, status: 'retryable-error' as const, error };
        }
      })();

      stopPromises.push(promise);
    }

    const results = await Promise.all(stopPromises);
    for (const result of results) {
      if (result.status !== 'submitted') {
        this.logCleanupError(result.jobId, result.error);
      }
    }
  }
}
