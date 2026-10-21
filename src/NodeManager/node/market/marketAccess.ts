import type { NosanaClient } from '@nosana/kit';
import {
  assertIsTransactionWithinSizeLimit,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionLifetimeConstraintFromCompiledTransactionMessage,
  isTransactionPartialSigner,
} from '@solana/kit';

import { HostManager } from './hostManager.js';

/**
 * The host-manager builds the access-key transaction, co-signs it with the
 * mint authority and submits it. We only sign it as fee payer.
 */
export class MarketAccessHandler {
  constructor(private kit: NosanaClient) {}

  public async submitAccessKey(accessKeyTx: string): Promise<string> {
    const result = await HostManager.submitAccessKeyTx(
      await this.signAsFeePayer(accessKeyTx),
    );

    if (result.status !== 'confirmed' || !result.signature) {
      throw new Error(
        `Access key transaction ${result.status}${
          result.reason ? `: ${result.reason}` : ''
        }`,
      );
    }

    return result.signature;
  }

  /**
   * Adds the node wallet's signature to the base64 wire transaction and hands
   * it back the same way. The signatures already on it, the mint authority's,
   * are kept; the wallet's signing throws if it is not one of the
   * transaction's signers.
   */
  private async signAsFeePayer(txBase64: string): Promise<string> {
    const feePayer = this.kit.wallet;
    if (!feePayer || !isTransactionPartialSigner(feePayer)) {
      throw new Error('The node wallet cannot sign the access key transaction');
    }

    const transaction = getTransactionDecoder().decode(
      getBase64Encoder().encode(txBase64),
    );
    assertIsTransactionWithinSizeLimit(transaction);
    // The signer takes the transaction with its lifetime, which the wire
    // format keeps only inside the message.
    const lifetimeConstraint =
      await getTransactionLifetimeConstraintFromCompiledTransactionMessage(
        getCompiledTransactionMessageDecoder().decode(transaction.messageBytes),
      );
    const [signatures] = await feePayer.signTransactions([
      { ...transaction, lifetimeConstraint },
    ]);

    return getBase64EncodedWireTransaction({
      ...transaction,
      signatures: { ...transaction.signatures, ...signatures },
    });
  }
}
