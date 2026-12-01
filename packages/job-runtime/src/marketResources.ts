import type { RequiredResource } from '@nosana/kit';

/** A market's required images and resources, as the node hands them (MARKET_RESOURCES). */
export type MarketResources = { images: string[]; resources: RequiredResource[] };

/**
 * Fetches a market's required images and resources where this runtime runs its jobs, ahead of
 * them (`--market-resources`). Here jobs run on the node's own host, whose node fetches them:
 * nothing to do. A runtime that runs jobs elsewhere fetches them there.
 */
export async function fetchMarketResources(market: MarketResources): Promise<void> {
  console.log(
    `${market.images.length} images and ${market.resources.length} resources: fetched by the node`,
  );
}
