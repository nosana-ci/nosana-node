import chalk from 'chalk';
import {
  RewardsClient,
  type Address,
  type Market,
  type NosanaClient,
  type Stake as StakeAccount,
  type TokenBalanceInfo,
} from '@nosana/kit';
import { isSolanaError, SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND } from '@solana/kit';

import { SECONDS_PER_DAY, sleep } from '../../utils/utils.js';

type Stake = {
  amount: number;
  duration: number;
};

const NO_STAKE_AMOUNT = 0;

function toStake(account: StakeAccount): Stake {
  return {
    amount: Number(account.amount),
    duration: Number(account.duration),
  };
}

export class StakeHandler {
  private address: Address;
  private stake: Stake = {
    amount: 0,
    duration: 0,
  };

  constructor(private kit: NosanaClient) {
    this.address = this.kit.wallet!.address;
  }

  /** Creates the node's NOS token account, when it has none yet. */
  async createAta() {
    try {
      const ata = await this.kit.nos.getATA(this.address);
      const instruction = await this.kit.solana.getCreateATAInstructionIfNeeded(
        ata,
        this.kit.config.programs.nosTokenAddress,
        this.address,
      );
      if (instruction) {
        await this.kit.solana.buildSignAndSend(instruction);
      }
    } catch (error) {
      throw new Error(`error creating NOS ATA: ${error}`);
    }
  }

  /**
   * Only an account the RPC answers as not there is a missing one; any other
   * failure is thrown, so the node never creates a stake it may already have.
   */
  async nodeHasStakingAccount(): Promise<boolean> {
    try {
      this.stake = toStake(await this.kit.stake.getByOwner(this.address));
      return true;
    } catch (error: any) {
      if (isSolanaError(error, SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND)) {
        return false;
      }
      throw new Error(`error getting node staking account: ${error}`);
    }
  }

  /**
   * An empty stake with a 14 day unstake duration, entered in the staking
   * rewards in the same transaction, as the node has always created it.
   */
  async createStakingAccount(): Promise<boolean> {
    try {
      await this.kit.solana.buildSignAndSend([
        await this.kit.stake.stake({ amount: 0, days: 14 }),
        ...(await this.enterRewardsInstructions()),
      ]);
      await sleep(4);
      this.stake = toStake(await this.kit.stake.getByOwner(this.address));
      return true;
    } catch (error) {
      throw new Error(`error creating or retriveing staking account: ${error}`);
    }
  }

  async topUpStakingAccount(market: Market): Promise<boolean> {
    try {
      const minStakeForMarket = Number(market?.nodeXnosMinimum) || 0;
      const currentStake = Number(this.stake.amount || 0);
      const diff = minStakeForMarket - currentStake;

      if (diff > 0) {
        await this.kit.solana.buildSignAndSend(
          await this.kit.stake.topup({ amount: diff }),
        );
        await sleep(4);
        this.stake = toStake(await this.kit.stake.getByOwner(this.address));
      }

      if (Number(this.stake.amount || 0) >= minStakeForMarket) {
        return true;
      } else {
        return false;
      }
    } catch (error) {
      throw new Error(`error creating or retriveing staking account: ${error}`);
    }
  }

  async failTopUpStakingAccount() {
    throw new Error(
      chalk.red(`Cannot enter Market, Insufficient Staked NOS for Market`),
    );
  }

  getStakeAccount(): Stake {
    return this.stake;
  }

  canProceedWithoutStake(
    market: Market,
    nosBalance: TokenBalanceInfo | undefined,
  ): boolean {
    const minStakeForMarket = Number(market?.nodeXnosMinimum) || 0;
    const currentStake = Number(this.stake.amount || 0);

    if (
      minStakeForMarket > NO_STAKE_AMOUNT &&
      currentStake < minStakeForMarket
    ) {
      const diff = minStakeForMarket - currentStake;
      if (
        !nosBalance ||
        !nosBalance.uiAmount ||
        Number(nosBalance.amount) < diff
      ) {
        return false;
      }
    }
    return true;
  }

  getStakeActionInfotext(market: Market): string {
    const minStakeForMarket = Number(market?.nodeXnosMinimum) || 0;
    const currentStake = Number(this.stake.amount || 0);

    let text = `Market requires a minimum of ${minStakeForMarket / 1e6
      } NOS to be staked.`;

    if (currentStake > 0) {
      text += ` You currently have ${chalk.bold(
        currentStake / 1e6,
      )} NOS staked.`;
    }

    return text;
  }

  /**
   * The rewards `enter` for the node's stake, when it has no rewards account
   * yet: one already there can't be entered again.
   */
  private async enterRewardsInstructions() {
    const rewards = this.kit.config.programs.rewardsAddress;
    const [stake, reward, reflection] = await Promise.all([
      this.kit.stake.getAddress(this.address),
      this.kit.solana.pda(['reward', this.address], rewards),
      this.kit.solana.pda(['reflection'], rewards),
    ]);
    const account = await RewardsClient.fetchMaybeRewardAccount(this.kit.solana.rpc, reward);
    if (account.exists) return [];

    return [
      RewardsClient.getEnterInstruction(
        { reflection, stake, reward, authority: this.kit.wallet! },
        { programAddress: rewards },
      ),
    ];
  }

  getStakeActionQuerytext(market: Market): string {
    const minStakeForMarket = Number(market?.nodeXnosMinimum) || 0;
    const currentStake = Number(this.stake.amount || 0);
    const diff = minStakeForMarket - currentStake;

    let text = chalk.yellow(
      `Do you want to top up your stake with ${chalk.bold(
        diff / 1e6,
      )} NOS with unstake duration of ${chalk.bold(
        this.stake.duration / SECONDS_PER_DAY,
      )} days? (Y/n):`,
    );

    return text;
  }
}
