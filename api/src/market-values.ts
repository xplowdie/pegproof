/**
 * The issuers' market values, from one dated market-data source for all five (CoinGecko's RWA issuer
 * data), read by scripts/market-values.ts into curated/market-values.json. They order the home's
 * issuer rows and are labelled as market data pegproof did not check.
 */
import { ISSUER_IDS, type IssuerId } from './pill-types.js';

export interface MarketValues {
  source: string;
  source_url: string;
  /** When the script read the source. */
  read_at: string;
  /** The time the source gives for its own figures. */
  data_time: string;
  /** Of the raw responses, in issuer order: anyone can re-read and compare. */
  sha256: string;
  values: Record<IssuerId, number | null>;
}

/** CoinGecko's RWA issuer id per issuer (api.coingecko.com/api/v3/rwas/issuers/list, read 2026-11-09). */
export const COINGECKO_ISSUER_IDS: Record<IssuerId, string> = {
  robinhood: 'robinhood-chain-stocks-ecosystem',
  coinbase: 'coinbase-ecosystem',
  ondo: 'ondo-tokenized-assets',
  xstocks: 'xstocks-ecosystem',
  bstocks: 'bstocks-ecosystem',
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

function fail(problem: string): never {
  throw new Error(`market values: ${problem}`);
}

export function validateMarketValues(v: any): MarketValues {
  if (typeof v?.source !== 'string' || !v.source) fail('source must be named');
  if (typeof v.source_url !== 'string' || !v.source_url.startsWith('https://')) fail('source_url must be https');
  if (typeof v.read_at !== 'string' || !ISO.test(v.read_at)) fail('read_at must be an ISO time');
  if (typeof v.data_time !== 'string' || !ISO.test(v.data_time)) fail('data_time must be an ISO time');
  if (typeof v.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(v.sha256)) fail('sha256 must be 64 hex digits');
  const values = {} as Record<IssuerId, number | null>;
  for (const id of ISSUER_IDS) {
    const x = v.values?.[id];
    if (x === undefined) fail(`${id}: missing (null when not available)`);
    if (x !== null && !(typeof x === 'number' && Number.isFinite(x) && x >= 0)) fail(`${id}: must be a non-negative number or null`);
    values[id] = x;
  }
  return { source: v.source, source_url: v.source_url, read_at: v.read_at, data_time: v.data_time, sha256: v.sha256, values };
}

/** Largest value first; issuers without one last, in the issuers' fixed order. */
export function orderIssuers(m: MarketValues): IssuerId[] {
  const rank = (id: IssuerId) => ISSUER_IDS.indexOf(id);
  return [...ISSUER_IDS].sort((a, b) => {
    const va = m.values[a];
    const vb = m.values[b];
    if (va === null && vb === null) return rank(a) - rank(b);
    if (va === null) return 1;
    if (vb === null) return -1;
    return vb - va || rank(a) - rank(b);
  });
}
