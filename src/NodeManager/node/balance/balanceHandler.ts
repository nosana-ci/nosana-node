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

  public async check(wait = false): Promise<void> {
    const solBalance = this.balances.sol;
    if (solBalance < MINIMUM_SOL_BALANCE) {
      const insufficentSolMessage = `SOL balance ${solBalance} should be 0.005 or higher. Send some SOL to your node address ${this.address} `;

      if (!wait) {
        throw new Error(insufficentSolMessage);
      }

      const spinner = ora({
        text: chalk.yellow(insufficentSolMessage),
        discardStdin: false,
      }).start();
      await this.waitForSufficentSol();
      spinner.succeed();
    }
  }

  public getNosBalance(): TokenBalanceInfo | undefined {
    return this.balances.nos;
  }
}
