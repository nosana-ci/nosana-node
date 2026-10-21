import { address, type Job, type NosanaClient } from '@nosana/kit';
import {
  isSolanaError,
  SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
} from '@solana/kit';
import chalk from 'chalk';

/**
 * Anchor's AccountNotInitialized, as a custom program error: the program was
 * handed an account that is not there, the run once it is closed.
 */
const ACCOUNT_NOT_INITIALIZED = 3012;

/**
 * What a closed run reads as in an error's message, or in the logs of the
 * transaction it failed: Anchor's AccountNotInitialized (in its logs, and as
 * the old SDK put it), the old SDK's fetch of an account that is not there,
 * the kit's finish finding no run for the job, and @solana/kit's fetch of an
 * account that is not there (as NODE_ENV=production words it too).
 */
const RUN_CLOSED_MESSAGES = [
  'AccountNotInitialized',
  'The program expected this account to be already initialized',
  'Account does not exist or has no data',
  'No job run account found',
  'Account not found at address',
  `Solana error #${SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND};`,
];

const isRunClosedMessage = (message: string) =>
  RUN_CLOSED_MESSAGES.some((closed) => message.includes(closed));

/**
 * Whether a submit failed because the run is already closed onchain: there is
 * nothing left to submit, and nothing to retry. The kit wraps what
 * @solana/kit throws (a NosanaError keeps it as `details`), which keeps the
 * error it was caused by (`cause`): a failed simulation by the instruction
 * error, with the transaction's logs. Each error down that chain is looked at.
 */
export function isRunClosedError(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; current != null && !seen.has(current); ) {
    seen.add(current);

    if (
      isSolanaError(current, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM) &&
      current.context.code === ACCOUNT_NOT_INITIALIZED
    ) {
      return true;
    }
    if (isSolanaError(current, SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND)) return true;
    if (
      isSolanaError(current, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE) &&
      current.context.logs?.some(isRunClosedMessage)
    ) {
      return true;
    }
    if (isRunClosedMessage(current instanceof Error ? current.message : String(current))) {
      return true;
    }

    const { cause, details } = current as { cause?: unknown; details?: unknown };
    current = cause ?? details;
  }
  return false;
}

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
