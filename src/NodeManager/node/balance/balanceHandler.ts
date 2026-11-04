import ora from 'ora';
import chalk from 'chalk';
import type { Address, NosanaClient, TokenBalanceInfo } from '@nosana/kit';

type Balances = {
  /** In SOL. */
  sol: number;
  /** Undefined while the node has no NOS token account. */
  nos: TokenBalanceInfo | undefined;
};

const MINIMUM_SOL_BALANCE = 0.005;

export class BalanceHandler {
  private address: Address;

  private balances: Balances = {
    sol: 0,
    nos: undefined,
  };

  constructor(private kit: NosanaClient) {
    this.address = this.kit.wallet!.address;
  }

  public async balance(): Promise<boolean> {
    try {
      this.balances.sol = (await this.kit.solana.getBalanceInfo(this.address)).uiAmount;
      const nos = await this.kit.nos.getBalanceInfo(this.address);
      this.balances.nos = nos.tokenAccount ? nos : undefined;

      return true;
    } catch (error) {
      return false;
    }
  }

  private async waitForSufficentSol() {
    let balancePollingInterval: NodeJS.Timeout;

    return new Promise((resolve) => {
      balancePollingInterval = setInterval(async () => {
        if (await this.balance()) {
          if (this.balances.sol > MINIMUM_SOL_BALANCE) {
            resolve(true);
          }
        }
      }, 30000);
    }).finally(() => clearInterval(balancePollingInterval));
  }

  private insufficientSolMessage(): string {
    return `SOL balance ${this.balances.sol} should be ${MINIMUM_SOL_BALANCE} or higher. Send some SOL to your node address ${this.address} `;
  }

  /** Whether the last read balance covers the node's transaction fees. */
  public sufficient(): boolean {
    return this.balances.sol >= MINIMUM_SOL_BALANCE;
  }

  /**
   * Waits for SOL to arrive. Called through the node's logging proxy, so the
   * node state says the node waits for SOL (and the API can tell), with the
   * balance it has and the balance it needs as the state's details.
   */
  public async waitForSol(): Promise<{ sol: number; required: number }> {
    const spinner = ora({
      text: chalk.yellow(this.insufficientSolMessage()),
      discardStdin: false,
    }).start();
    await this.waitForSufficentSol();
    spinner.succeed();
    return { sol: this.balances.sol, required: MINIMUM_SOL_BALANCE };
  }

  public async check(): Promise<void> {
    if (!this.sufficient()) {
      throw new Error(this.insufficientSolMessage());
    }
  }

  public getSolBalance(): number {
    return this.balances.sol;
  }

  public getNosBalance(): TokenBalanceInfo | undefined {
    return this.balances.nos;
  }
}
