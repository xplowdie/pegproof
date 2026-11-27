import { PRICE_FEEDS, type PriceFeed } from './price-feeds.gen.js';

export type { PriceFeed };

/**
 * True when a Chainlink feed's on-chain `description()` names exactly this ticker against USD.
 * Robinhood's feeds use three spellings ("RHNVDA / USD", "Robinhood NVDA / USD",
 * "Robinhood DELL-USD"), so the prefix and separator vary but the ticker must match in full:
 * "RHMU / USD" is MU, never U or MUX.
 */
export function descriptionMatchesTicker(description: string, ticker: string): boolean {
  const m = /^(?:Robinhood\s+|RH)([A-Z0-9.]+)\s*(?:\/\s*USD|-USD)$/.exec(description.trim());
  return m !== null && m[1] === ticker;
}

const BY_TOKEN: ReadonlyMap<string, PriceFeed> = new Map(PRICE_FEEDS.map((f) => [f.token, f]));

/** The verified feed for a token address, if one exists. */
export function feedForToken(tokenAddress: string): PriceFeed | undefined {
  return BY_TOKEN.get(tokenAddress.toLowerCase());
}
