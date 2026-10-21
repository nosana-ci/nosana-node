import type { Address, Market, NosanaClient } from '@nosana/kit';
import { EMPTY_ADDRESS } from '../../jobs/index.js';

export class KeyHandler {
  private address: Address;
  private key: Address | undefined;
  private market: Address | undefined;

  constructor(private kit: NosanaClient) {
    this.address = this.kit.wallet!.address;
  }

  getMarket(): Address | undefined {
    return this.market;
  }

  setMarket(market?: Address) {
    this.market = market;
  }

  getAccessKey(): Address | undefined {
    return this.key;
  }

  setAccessKey(key?: Address) {
    this.key = key;
  }

  doesMarketNeedAccessKey(market: Market): boolean {
    if (market!.nodeAccessKey === EMPTY_ADDRESS) {
      return false;
    }

    return true;
  }

  /**
   * The node's access key for the market: the first NFT it holds from the
   * market's access key collection. The lookup throws when the RPC fails, which
   * says nothing of whether the node holds a key, so the key found before is
   * kept and the check fails, to be run again; only a lookup that answers
   * finds the node without one.
   */
  async loadAccessKeyFromChain(market: Market): Promise<Address | undefined> {
    let key: Address | undefined;
    try {
      key = await this.kit.solana.getNftFromCollection(
        this.address,
        market!.nodeAccessKey,
      );
    } catch (error) {
      throw new Error(`error loading Access Key from chain: ${error}`);
    }

    this.key = key;
    if (!this.key) {
      throw new Error('error loading Access Key from chain: Error: Could not find access key');
    }

    return this.key;
  }
}
