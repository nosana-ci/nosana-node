import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MarketAccessHandler } from '../marketAccess.js';
import { HostManager } from '../hostManager.js';

vi.mock('../hostManager.js', () => ({
  HostManager: { submitAccessKeyTx: vi.fn() },
}));

const submit = vi.mocked(HostManager.submitAccessKeyTx);

/**
 * The kit does the signing: the node decodes the host-manager's base64 wire
 * transaction with it, adds its wallet's signature and encodes it back.
 */
function makeHandler() {
  const wallet = { address: 'node', signTransactions: vi.fn() };
  const decoded = { messageBytes: 'message', signatures: { mint: 'mint signature' } };
  const signed = { ...decoded, signatures: { ...decoded.signatures, node: 'node signature' } };
  const kit = {
    wallet,
    solana: {
      deserializeTransaction: vi.fn(async () => decoded),
      signTransactionWithSigners: vi.fn(async () => signed),
      serializeTransaction: vi.fn(() => 'signed base64'),
    },
  };
  return { handler: new MarketAccessHandler(kit as any), kit, wallet, decoded, signed };
}

describe('MarketAccessHandler', () => {
  beforeEach(() => {
    submit.mockResolvedValue({ status: 'confirmed', signature: 'signature' } as any);
  });

  it('signs the host’s transaction as fee payer and hands it back as base64', async () => {
    const { handler, kit, wallet, decoded, signed } = makeHandler();

    await expect(handler.submitAccessKey('received base64')).resolves.toBe('signature');

    expect(kit.solana.deserializeTransaction).toHaveBeenCalledWith('received base64');
    expect(kit.solana.signTransactionWithSigners).toHaveBeenCalledWith(decoded, [wallet]);
    expect(kit.solana.serializeTransaction).toHaveBeenCalledWith(signed);
    expect(submit).toHaveBeenCalledWith('signed base64');
  });

  it('refuses a transaction the node cannot sign', async () => {
    const { handler, kit } = makeHandler();
    kit.solana.signTransactionWithSigners.mockRejectedValue(new Error('not a signer'));

    await expect(handler.submitAccessKey('received base64')).rejects.toThrow('not a signer');
    expect(submit).not.toHaveBeenCalled();
  });

  it('needs a wallet', async () => {
    const { handler, kit } = makeHandler();
    (kit as { wallet: unknown }).wallet = undefined;

    await expect(handler.submitAccessKey('received base64')).rejects.toThrow(
      'The node wallet cannot sign the access key transaction',
    );
  });

  it('fails when the host-manager does not confirm it', async () => {
    submit.mockResolvedValue({ status: 'failed', reason: 'expired' } as any);

    await expect(makeHandler().handler.submitAccessKey('received base64')).rejects.toThrow(
      'Access key transaction failed: expired',
    );
  });
});
