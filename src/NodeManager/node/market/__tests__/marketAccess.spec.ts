import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccountRole,
  appendTransactionMessageInstruction,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  type Blockhash,
  type KeyPairSigner,
} from '@solana/kit';

import { MarketAccessHandler } from '../marketAccess.js';
import { HostManager } from '../hostManager.js';
import { randomAddress } from '../../__tests__/kitFakes.js';

vi.mock('../hostManager.js', () => ({
  HostManager: { submitAccessKeyTx: vi.fn() },
}));

const submit = vi.mocked(HostManager.submitAccessKeyTx);

/**
 * The access key transaction as the host-manager hands it over: the node as
 * fee payer, signed by the mint authority only, as base64 wire bytes.
 */
async function hostTransaction(node: KeyPairSigner, mintAuthority: KeyPairSigner) {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(node.address, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: getBase58Decoder().decode(
            crypto.getRandomValues(new Uint8Array(32)),
          ) as Blockhash,
          lastValidBlockHeight: 100n,
        },
        m,
      ),
    (m) =>
      appendTransactionMessageInstruction(
        {
          programAddress: randomAddress(),
          accounts: [{ address: mintAuthority.address, role: AccountRole.READONLY_SIGNER }],
          data: new Uint8Array([1, 2, 3]),
        },
        m,
      ),
  );
  const transaction = await partiallySignTransaction(
    [mintAuthority.keyPair],
    compileTransaction(message),
  );
  return getBase64EncodedWireTransaction(transaction);
}

const decode = (base64: string) =>
  getTransactionDecoder().decode(getBase64Encoder().encode(base64));

describe('MarketAccessHandler', () => {
  let node: KeyPairSigner;
  let mintAuthority: KeyPairSigner;

  beforeEach(async () => {
    node = await generateKeyPairSigner();
    mintAuthority = await generateKeyPairSigner();
    submit.mockResolvedValue({ status: 'confirmed', signature: 'signature' } as any);
  });

  it('signs the host’s transaction as fee payer and hands it back as base64', async () => {
    const received = await hostTransaction(node, mintAuthority);

    await expect(
      new MarketAccessHandler({ wallet: node } as any).submitAccessKey(received),
    ).resolves.toBe('signature');

    const [signed] = submit.mock.calls[0];
    const before = decode(received);
    const after = decode(signed);

    // the same message, the mint authority's signature kept, the node's added
    expect(after.messageBytes).toEqual(before.messageBytes);
    expect(Object.keys(after.signatures)).toEqual(Object.keys(before.signatures));
    expect(after.signatures[mintAuthority.address]).toEqual(
      before.signatures[mintAuthority.address],
    );
    expect(before.signatures[node.address]).toBeNull();
    expect(
      await verifySignature(
        node.keyPair.publicKey,
        after.signatures[node.address]!,
        after.messageBytes,
      ),
    ).toBe(true);

    // round-trips: what it sends is the wire form of what it decoded
    expect(getBase64EncodedWireTransaction(after)).toBe(signed);
  });

  it('refuses a transaction the node is not a signer of', async () => {
    const other = await generateKeyPairSigner();
    const received = await hostTransaction(other, mintAuthority);

    await expect(
      new MarketAccessHandler({ wallet: node } as any).submitAccessKey(received),
    ).rejects.toThrow();
    expect(submit).not.toHaveBeenCalled();
  });

  it('fails when the host-manager does not confirm it', async () => {
    submit.mockResolvedValue({ status: 'failed', reason: 'expired' } as any);

    await expect(
      new MarketAccessHandler({ wallet: node } as any).submitAccessKey(
        await hostTransaction(node, mintAuthority),
      ),
    ).rejects.toThrow('Access key transaction failed: expired');
  });
});
