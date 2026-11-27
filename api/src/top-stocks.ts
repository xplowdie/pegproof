/**
 * The home page's example stocks and its dot matrix (spec 2026-11-26-home-first-screen). Counted from
 * the stock index (with Coinbase's tokens merged in by the route while B20 is on): an issuer with
 * several tokens of one stock counts once.
 *
 * 2026-11-27: 41 stocks tie at all five issuers, so ordering by issuers then ticker opened on AAOI
 * and left Tesla out. The home names a fixed set of well-known stocks instead: an editorial pick, not a
 * ranking, under the count of stocks that have the most issuers.
 */
import { ISSUER_IDS, type IssuerId } from './pill-types.js';
import type { Stock } from './stocks.js';

export interface TopStock {
  key: string;
  ticker: string;
  name: string;
  issuers: IssuerId[];
  /** One token per issuer, the first the index gives; `page` is that issuer's section of the stock's page. */
  tokens: { issuer: IssuerId; symbol: string; page: string | null }[];
}

/** The well-known stocks the home shows, in this order, Tesla first (the search box names Tesla too). */
export const EXAMPLE_STOCKS = ['TSLA', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'META', 'NFLX'] as const;

export interface MostIssuers {
  /** The most issuers any one stock has. */
  issuers: number;
  /** How many stocks have that many. */
  count: number;
}

function topStock(s: Stock): TopStock {
  const first = new Map<IssuerId, string>();
  for (const t of s.tokens) if (!first.has(t.issuer)) first.set(t.issuer, t.symbol);
  const issuers = ISSUER_IDS.filter((i) => first.has(i));
  return { key: s.key, ticker: s.ticker, name: s.name, issuers, tokens: issuers.map((i) => ({ issuer: i, symbol: first.get(i)!, page: `/t/${s.key}#${i}` })) };
}

/** The examples the index has, in EXAMPLE_STOCKS order. */
export function exampleStocks(index: ReadonlyMap<string, Stock>): TopStock[] {
  return EXAMPLE_STOCKS.flatMap((k) => {
    const s = index.get(k);
    return s ? [topStock(s)] : [];
  });
}

export function mostIssuers(index: ReadonlyMap<string, Stock>): MostIssuers {
  const counts = [...index.values()].map((s) => new Set(s.tokens.map((t) => t.issuer)).size);
  const issuers = Math.max(0, ...counts);
  return { issuers, count: counts.filter((n) => n === issuers).length };
}

/** The matrix's tabs: the first five examples. */
export function matrixTabs(top: readonly TopStock[]): TopStock[] {
  return top.slice(0, 5);
}
