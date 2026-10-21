import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSigner, RewardsClient } from '@nosana/kit';
import { SolanaError, SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND } from '@solana/kit';

import { StakeHandler } from '../StakeHandler.js';
import { randomAddress, rpcAccount } from '../../__tests__/kitFakes.js';

vi.mock('../../../utils/utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/utils.js')>()),
  sleep: async () => undefined,
}));

const REWARDS = randomAddress();
const NOS = randomAddress();

/**
 * A kit whose stake program and RPC the test sets: `rewardAccount` is the
 * node's rewards account as the RPC answers it, null when there is none.
 */
async function makeHandler() {
  const wallet = await generateKeyPairSigner();
  const ata = randomAddress();
  const state = { rewardAccount: null as unknown };
  const kit = {
    wallet,
    config: { programs: { nosTokenAddress: NOS, rewardsAddress: REWARDS } },
    nos: { getATA: vi.fn(async () => ata) },
    stake: {
      getByOwner: vi.fn(),
      getAddress: vi.fn(async () => randomAddress()),
      stake: vi.fn(async (params: unknown) => ({ ix: 'stake', params })),
      topup: vi.fn(async (params: unknown) => [{ ix: 'topup', params }]),
    },
    solana: {
      getCreateATAInstructionIfNeeded: vi.fn(),
      buildSignAndSend: vi.fn(async () => 'signature'),
      pda: vi.fn(async () => randomAddress()),
      rpc: {
        getAccountInfo: vi.fn(() => ({
          send: async () => ({ context: { slot: 1n }, value: state.rewardAccount }),
        })),
      },
    },
  };
  return { handler: new StakeHandler(kit as any), kit, wallet, ata, state };
}

const stakeAccount = (amount: number) => ({ amount, duration: 14 * 86400 });
const market = (nodeXnosMinimum: number) => ({ nodeXnosMinimum }) as any;
const notFound = () =>
  new SolanaError(SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND, { address: randomAddress() });

describe('StakeHandler', () => {
  let h: Awaited<ReturnType<typeof makeHandler>>;

  beforeEach(async () => {
    h = await makeHandler();
  });

  describe('NOS token account', () => {
    it('creates it when the node has none', async () => {
      const instruction = { ix: 'create ata' };
      h.kit.solana.getCreateATAInstructionIfNeeded.mockResolvedValue(instruction);

      await h.handler.createAta();

      expect(h.kit.solana.getCreateATAInstructionIfNeeded).toHaveBeenCalledWith(
        h.ata,
        NOS,
        h.wallet.address,
      );
      expect(h.kit.solana.buildSignAndSend).toHaveBeenCalledWith(instruction);
    });

    it('sends nothing when the node has one', async () => {
      h.kit.solana.getCreateATAInstructionIfNeeded.mockResolvedValue(null);

      await h.handler.createAta();

      expect(h.kit.solana.buildSignAndSend).not.toHaveBeenCalled();
    });

    it('fails when it cannot be made', async () => {
      h.kit.solana.getCreateATAInstructionIfNeeded.mockResolvedValue({});
      h.kit.solana.buildSignAndSend.mockRejectedValue(new Error('no SOL'));

      await expect(h.handler.createAta()).rejects.toThrow('error creating NOS ATA: Error: no SOL');
    });
  });

  describe('stake account', () => {
    it('reads the stake the node has', async () => {
      h.kit.stake.getByOwner.mockResolvedValue(stakeAccount(5e6));

      await expect(h.handler.nodeHasStakingAccount()).resolves.toBe(true);

      expect(h.kit.stake.getByOwner).toHaveBeenCalledWith(h.wallet.address);
      expect(h.handler.getStakeAccount()).toEqual({ amount: 5e6, duration: 14 * 86400 });
    });

    it('takes only an account not found for a missing stake', async () => {
      h.kit.stake.getByOwner.mockRejectedValueOnce(notFound());
      await expect(h.handler.nodeHasStakingAccount()).resolves.toBe(false);

      h.kit.stake.getByOwner.mockRejectedValueOnce(new Error('fetch failed'));
      await expect(h.handler.nodeHasStakingAccount()).rejects.toThrow(
        'error getting node staking account: Error: fetch failed',
      );
    });

    it('creates an empty 14 day stake entered in the rewards when missing', async () => {
      h.kit.stake.getByOwner.mockRejectedValueOnce(notFound());
      h.kit.stake.getByOwner.mockResolvedValue(stakeAccount(0));

      expect(await h.handler.nodeHasStakingAccount()).toBe(false);
      await h.handler.createStakingAccount();

      expect(h.kit.stake.stake).toHaveBeenCalledWith({ amount: 0, days: 14 });
      const [sent] = h.kit.solana.buildSignAndSend.mock.calls[0] as unknown as [any[]];
      expect(sent).toHaveLength(2);
      expect(sent[0]).toEqual({ ix: 'stake', params: { amount: 0, days: 14 } });
      expect(sent[1].programAddress).toBe(REWARDS);
      expect(sent[1].accounts.at(3).address).toBe(h.wallet.address);
      expect(h.handler.getStakeAccount()).toEqual({ amount: 0, duration: 14 * 86400 });
    });

    it('does not enter the rewards again when the node is already in them', async () => {
      h.state.rewardAccount = rpcAccount(
        RewardsClient.getRewardAccountEncoder().encode({
          authority: h.wallet.address,
          bump: 255,
          reflection: 0,
          xnos: 0,
        }),
        REWARDS,
      );
      h.kit.stake.getByOwner.mockResolvedValue(stakeAccount(0));

      await h.handler.createStakingAccount();

      const [sent] = h.kit.solana.buildSignAndSend.mock.calls[0] as unknown as [any[]];
      expect(sent).toEqual([{ ix: 'stake', params: { amount: 0, days: 14 } }]);
    });
  });

  describe('market minimum', () => {
    const nos = (amount: bigint) =>
      ({ amount, uiAmount: Number(amount) / 1e6, decimals: 6, tokenAccount: randomAddress() }) as any;

    it('tops the stake up by the difference, in base units, when below the minimum', async () => {
      h.kit.stake.getByOwner.mockResolvedValueOnce(stakeAccount(2e6));
      await h.handler.nodeHasStakingAccount();
      h.kit.stake.getByOwner.mockResolvedValue(stakeAccount(10e6));

      await expect(h.handler.topUpStakingAccount(market(10e6))).resolves.toBe(true);

      expect(h.kit.stake.topup).toHaveBeenCalledWith({ amount: 8e6 });
      expect(h.kit.solana.buildSignAndSend).toHaveBeenCalledWith([
        { ix: 'topup', params: { amount: 8e6 } },
      ]);
    });

    it('sends no topup when the stake is at or above the minimum', async () => {
      h.kit.stake.getByOwner.mockResolvedValue(stakeAccount(10e6));
      await h.handler.nodeHasStakingAccount();

      await expect(h.handler.topUpStakingAccount(market(10e6))).resolves.toBe(true);
      await expect(h.handler.topUpStakingAccount(market(5e6))).resolves.toBe(true);

      expect(h.kit.stake.topup).not.toHaveBeenCalled();
      expect(h.kit.solana.buildSignAndSend).not.toHaveBeenCalled();
    });

    // The rule as it was: below the minimum, the node proceeds without asking
    // for a topup when the NOS it holds covers the difference.
    it('proceeds without asking when the stake, or the NOS held, covers the minimum', async () => {
      h.kit.stake.getByOwner.mockResolvedValue(stakeAccount(2e6));
      await h.handler.nodeHasStakingAccount();

      expect(h.handler.canProceedWithoutStake(market(0), undefined)).toBe(true);
      expect(h.handler.canProceedWithoutStake(market(2e6), undefined)).toBe(true);
      expect(h.handler.canProceedWithoutStake(market(10e6), undefined)).toBe(false);
      expect(h.handler.canProceedWithoutStake(market(10e6), nos(7_999_999n))).toBe(false);
      expect(h.handler.canProceedWithoutStake(market(10e6), nos(8_000_000n))).toBe(true);
    });
  });
});
