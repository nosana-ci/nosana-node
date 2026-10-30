import { address, isRunClosedError, type Job, type NosanaClient } from '@nosana/kit';
import chalk from 'chalk';

export class JobRegistry {
  private static instance: JobRegistry;
  private registry = new Map<string, Job>();

  private constructor() {}

  public static getInstance(): JobRegistry {
    if (!JobRegistry.instance) {
      JobRegistry.instance = new JobRegistry();
    }
    return JobRegistry.instance;
  }

  public register(jobId: string, job: Job) {
    this.registry.set(jobId, job);
  }

  public get(jobId: string): Job | undefined {
    return this.registry.get(jobId);
  }

  public remove(jobId: string) {
    this.registry.delete(jobId);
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
    kit: NosanaClient,
    resultHash: (jobId: string) => Promise<string>,
  ): Promise<void> {
    const stopPromises: Promise<{
      jobId: string;
      status: 'submitted' | 'stale' | 'retryable-error';
      error?: unknown;
    }>[] = [];

    for (const jobId of this.registry.keys()) {
      const promise = (async () => {
        try {
          const ipfsResultsHash = await resultHash(jobId);

          // finish finds the job's run itself, and may come with the
          // instructions that make the token accounts it pays into
          await kit.solana.buildSignAndSend(
            await kit.jobs.finish({ job: address(jobId), ipfsResultsHash }),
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
