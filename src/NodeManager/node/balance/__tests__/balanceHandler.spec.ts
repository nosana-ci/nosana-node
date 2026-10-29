import { describe, expect, it, vi } from 'vitest';

import { BalanceHandler } from '../balanceHandler.js';
import { randomAddress } from '../../__tests__/kitFakes.js';

/**
 * The kit answers balances as balance info; the node keeps SOL as its UI
 * amount and NOS as the kit's balance info, none while the node has no NOS
 * token account.
 */
function makeHandler(lamports: bigint, tokenAccount: string | null) {
  const node = randomAddress();
  const nos = { amount: 3_000_000n, decimals: 6, uiAmount: 3, tokenAccount };
  const sol = { amount: lamports, decimals: 9, uiAmount: Number(lamports) / 1e9, mint: 'SOL' };
  const kit = {
    wallet: { address: node },
    solana: { getBalanceInfo: vi.fn(async () => sol) },
    nos: { getBalanceInfo: vi.fn(async () => nos) },
  };
  return { handler: new BalanceHandler(kit as any), kit, node, nos };
}

describe('BalanceHandler', () => {
  it('reads the node’s SOL and NOS', async () => {
    const { handler, kit, node, nos } = makeHandler(10_000_000n, randomAddress());

    await expect(handler.balance()).resolves.toBe(true);

    expect(kit.solana.getBalanceInfo).toHaveBeenCalledWith(node);
    expect(kit.nos.getBalanceInfo).toHaveBeenCalledWith(node);
    expect(handler.getNosBalance()).toBe(nos);
    await expect(handler.check()).resolves.toBeUndefined();
  });

  it('has no NOS balance without a token account', async () => {
    const { handler } = makeHandler(10_000_000n, null);

    await handler.balance();

    expect(handler.getNosBalance()).toBeUndefined();
  });

  it('fails the check below 0.005 SOL, in SOL', async () => {
    const { handler, node } = makeHandler(4_000_000n, null);

    await handler.balance();

    await expect(handler.check()).rejects.toThrow(
      `SOL balance 0.004 should be 0.005 or higher. Send some SOL to your node address ${node} `,
    );
  });

  it('reports a balance it cannot read', async () => {
    const { handler, kit } = makeHandler(0n, null);
    kit.solana.getBalanceInfo.mockRejectedValue(new Error('rpc down'));

    await expect(handler.balance()).resolves.toBe(false);
  });
});
