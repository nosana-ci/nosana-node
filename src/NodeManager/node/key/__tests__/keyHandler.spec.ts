import { describe, expect, it, vi } from 'vitest';
import { ErrorCodes, NosanaError } from '@nosana/kit';

import { KeyHandler } from '../keyHandler.js';
import { EMPTY_ADDRESS } from '../../../jobs/index.js';
import { randomAddress } from '../../__tests__/kitFakes.js';

/**
 * A market with an access key collection needs the node to hold an NFT from
 * it. The kit's lookup throws on an RPC failure, which is not the node
 * holding no key.
 */
function makeHandler() {
  const node = randomAddress();
  const getNftFromCollection = vi.fn();
  const kit = { wallet: { address: node }, solana: { getNftFromCollection } };
  return { handler: new KeyHandler(kit as any), getNftFromCollection, node };
}

const marketWithKey = () => ({ nodeAccessKey: randomAddress() }) as any;

describe('KeyHandler', () => {
  it('needs no access key for a market whose key is the empty address', () => {
    const { handler } = makeHandler();

    expect(handler.doesMarketNeedAccessKey({ nodeAccessKey: EMPTY_ADDRESS } as any)).toBe(false);
    expect(handler.doesMarketNeedAccessKey(marketWithKey())).toBe(true);
  });

  it('loads the NFT the node holds from the market’s collection', async () => {
    const { handler, getNftFromCollection, node } = makeHandler();
    const market = marketWithKey();
    const key = randomAddress();
    getNftFromCollection.mockResolvedValue(key);

    await expect(handler.loadAccessKeyFromChain(market)).resolves.toBe(key);

    expect(getNftFromCollection).toHaveBeenCalledWith(node, market.nodeAccessKey);
    expect(handler.getAccessKey()).toBe(key);
  });

  it('fails when the node holds no key from the collection', async () => {
    const { handler, getNftFromCollection } = makeHandler();
    handler.setAccessKey(randomAddress());
    getNftFromCollection.mockResolvedValue(undefined);

    await expect(handler.loadAccessKeyFromChain(marketWithKey())).rejects.toThrow(
      'error loading Access Key from chain: Error: Could not find access key',
    );
    expect(handler.getAccessKey()).toBeUndefined();
  });

  it('fails on an RPC error without taking it for the node having no key', async () => {
    const { handler, getNftFromCollection } = makeHandler();
    const key = randomAddress();
    handler.setAccessKey(key);
    getNftFromCollection.mockRejectedValue(
      new NosanaError('Failed to get NFT from collection', ErrorCodes.RPC_ERROR),
    );

    const failure = handler.loadAccessKeyFromChain(marketWithKey());

    await expect(failure).rejects.toThrow('Failed to get NFT from collection');
    await expect(failure).rejects.not.toThrow('Could not find access key');
    expect(handler.getAccessKey()).toBe(key);
  });
});
