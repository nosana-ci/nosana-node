import { JobsClient, type Address, type NosanaClient, type Run } from '@nosana/kit';
import {
  getBase58Decoder,
  parseBase64RpcAccount,
  type Base58EncodedBytes,
  type EncodedAccount,
} from '@solana/kit';

import type { NodeRepository } from '../../repository/NodeRepository.js';
import { watch } from '../utils/subscription.js';

/** Where a run account keeps its node. */
const RUN_NODE_OFFSET = 40n;

/** A run account, as the kit's jobs.runs answers it. */
function toRun(account: EncodedAccount): Run {
  const { address, data } = JobsClient.decodeRunAccount(account);
  const { discriminator: _, ...run } = data;
  return { address, ...run, time: Number(run.time) };
}

export class RunHandler {
  private run: Run | undefined;
  private address: Address;
  private runSubscription?: AbortController;
  private getRunsInterval?: NodeJS.Timeout;

  constructor(
    private kit: NosanaClient,
    /** Holds the last job the node submitted, whose run is not one to take. */
    private repository: Pick<NodeRepository, 'getFinishedJob'>,
  ) {
    this.address = this.kit.wallet!.address;
  }

  /**
   * A run for a job the node already submitted a result for: closed onchain,
   * but an RPC lagging behind can still answer it, and taking it would run
   * the job again.
   */
  private isFinished(run: Run): boolean {
    return run.job === this.repository.getFinishedJob();
  }

  public getRun(): Run | undefined {
    return this.run;
  }

  public setRun(run: Run): void {
    this.run = run;
  }

  public clearRun(): void {
    this.run = undefined;
  }

  public async stopRun(): Promise<boolean> {
    if (this.run) {
      try {
        await this.kit.solana.buildSignAndSend(
          await this.kit.jobs.quit({ run: this.run.address }),
        );
      } catch (e: any) {
        return false;
      }
    }
    return true;
  }

  public async checkRun(): Promise<Run | undefined> {
    const runs = await this.kit.jobs.runs({ node: this.address });

    const run = runs?.find((candidate) => !this.isFinished(candidate));
    if (!run) {
      this.clearRun();
      return this.getRun();
    }

    this.setRun(run);
    return this.getRun();
  }

  // Start monitoring run status
  public async startRunMonitoring(callback: Function): Promise<Run> {
    /**
     * we want to check if we have a pending run set
     * (this would be set when checking pending using `@checkRun`)
     * if their is a run, we would return that instead instead of listening
     */
    let run;
    if ((run = this.getRun())) {
      return run as Run;
    }

    return new Promise<Run>(async (resolve, reject) => {
      try {
        // Set up real-time listener for run status changes: the run
        // accounts made for this node
        const subscription = new AbortController();
        this.runSubscription = subscription;
        void watch(
          (abortSignal) =>
            this.kit.solana.rpcSubscriptions
              .programNotifications(this.kit.config.programs.jobsAddress, {
                encoding: 'base64',
                commitment: 'confirmed',
                filters: this.runFilters(),
              })
              .subscribe({ abortSignal }),
          ({ value }) => {
            const run = toRun(parseBase64RpcAccount(value.pubkey, value.account));
            if (this.isFinished(run)) return;
            this.setRun(run);
            resolve(run);
          },
          subscription.signal,
        );

        // Set interval to check run status every 5 minutes
        this.getRunsInterval = setInterval(async () => {
          let run: Run | undefined;
          try {
            const health = await callback();
            if (!health) {
              reject(new Error('HealthCheck failed'));
            }
            run = await this.checkRun();
            if (run) {
              resolve(run);
            }
          } catch (error) {
            reject(error);
          }
        }, 60000 * 5);

        let run: Run | undefined;
        try {
          run = await this.checkRun();
          if (run) {
            resolve(run);
          }
        } catch (error) {
          reject(error);
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  // Stop monitoring run status
  public stopRunMonitoring(): void {
    if (this.getRunsInterval) {
      clearInterval(this.getRunsInterval);
      this.getRunsInterval = undefined;
    }
    this.runSubscription?.abort();
    this.runSubscription = undefined;
  }

  /** The run accounts of this node: their discriminator, and the node. */
  private runFilters() {
    const base58 = getBase58Decoder();
    return [
      {
        memcmp: {
          offset: 0n,
          bytes: base58.decode(JobsClient.RUN_ACCOUNT_DISCRIMINATOR) as Base58EncodedBytes,
          encoding: 'base58' as const,
        },
      },
      {
        memcmp: {
          offset: RUN_NODE_OFFSET,
          bytes: this.address as string as Base58EncodedBytes,
          encoding: 'base58' as const,
        },
      },
    ];
  }

  public async stop(): Promise<void> {
    this.stopRunMonitoring();

    /**
     * we don't want to stop the job/run under any circumstances
     */
    // await this.stopRun();

    this.clearRun();
  }

  public async clean(): Promise<void> {
    this.stopRunMonitoring();
    this.clearRun();
  }
}
