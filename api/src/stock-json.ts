/** GET /v1/stock/{TICKER}: one stock across issuers as JSON, every token with its list's source and date. */
import { CANONICAL_ORIGIN } from './address.js';
import { BSTOCKS_FOUND_READ_ON, ISSUER_LISTS_AS_OF, ISSUER_LISTS_SOURCES } from './issuer-lists.gen.js';
import { REGISTRY_AS_OF } from './registry.gen.js';
import type { Stock, StockToken } from './stocks.js';
import { COINBASE_LIST_URL } from '../../b20/src/config.js';
import { PILL_NAMES, type PillName } from './pill-types.js';
import type { Pill, PillAsOf } from './pills.js';

/** One pill as JSON: its state and counts, and what it is as of. */
export interface PillJson {
  state: Pill['state'];
  red: number;
  open: number;
  checked: number;
  total: number;
  as_of: PillAsOf;
}

export interface StockJsonOptions {
  /** The comparison's pills per token; without it tokens carry `checks: null`. */
  pillsFor?: (t: StockToken) => Record<PillName, Pill> | null;
  /** The day of the Coinbase list the B20 summary was built on (only when its switch is on). */
  coinbaseListDay?: string | null;
}

/** A pill strip as JSON: state, counts and as-of per pill; null when the token has no pills. */
export function checksJson(p: Record<PillName, Pill> | null): Record<PillName, PillJson> | null {
  if (!p) return null;
  return Object.fromEntries(PILL_NAMES.map((n) => [n, { state: p[n].state, red: p[n].red, open: p[n].open, checked: p[n].checked, total: p[n].total, as_of: p[n].asOf }])) as Record<PillName, PillJson>;
}

export function listOf(t: StockToken, coinbaseListDay: string | null = null): { source: string; as_of: string } {
  if (t.issuer === 'robinhood') return { source: `${CANONICAL_ORIGIN}/registry.json`, as_of: REGISTRY_AS_OF };
  if (t.issuer === 'coinbase' && coinbaseListDay) return { source: COINBASE_LIST_URL, as_of: coinbaseListDay };
  if (t.basis === 'found-on-chain') return { source: `${CANONICAL_ORIGIN}/bstocks`, as_of: BSTOCKS_FOUND_READ_ON };
  if (t.issuer === 'ondo' || t.issuer === 'xstocks' || t.issuer === 'bstocks') return { source: ISSUER_LISTS_SOURCES[t.issuer], as_of: ISSUER_LISTS_AS_OF[t.issuer] };
  throw new Error(`no list source for ${t.issuer}`);
}

export function stockJson(
  stock: Stock,
  opts: StockJsonOptions = {}
): { key: string; ticker: string; name: string; isin: string | null; tokens: (StockToken & { list: { source: string; as_of: string }; checks: Record<PillName, PillJson> | null })[] } {
  return {
    key: stock.key,
    ticker: stock.ticker,
    name: stock.name,
    isin: stock.isin,
    tokens: stock.tokens.map((t) => ({
      ...t,
      page: t.page ? `${CANONICAL_ORIGIN}${t.page}` : null,
      list: listOf(t, opts.coinbaseListDay ?? null),
      checks: checksJson(opts.pillsFor?.(t) ?? null),
    })),
  };
}
