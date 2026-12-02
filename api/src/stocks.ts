/**
 * One stock across issuers: every token of the same US-listed stock, joined by its US ticker (one
 * listing per ticker at a time). ISINs are not the join: on 2026-11-09, 32 US tickers had different
 * ISINs at Ondo and xStocks, most of them Ondo's ISIN column shifted by one row (F carried FIG's);
 * they are reported in curated/issuer-lists/stock-map.md. US listings only in v1: an
 * issuer's row for a stock listed elsewhere (London, Hong Kong...) stays off the stock pages and is
 * counted in curated/issuer-lists/stock-map.md. Coinbase's tokens join at render, behind the
 * B20 switch.
 */
import { stockKey } from '../../registry/src/stock-key.js';
import { bstocksFound, bstocksSymbols, listedTokens, type BStocksSymbol, type ListedToken } from './issuer-lists.js';
import { ISSUER_IDS, type IssuerId } from './pill-types.js';
import { REGISTRY } from './registry.gen.js';

export interface StockToken {
  issuer: IssuerId;
  symbol: string;
  chain_ids: number[];
  /** null: the issuer publishes no address list. */
  address: string | null;
  /** found-on-chain: bStocks' tokens found on chain, not on an issuer list. */
  basis: 'registry' | 'published-list' | 'found-on-chain';
  page: string | null;
}

export interface Stock {
  key: string;
  ticker: string;
  name: string;
  isin: string | null;
  tokens: StockToken[];
}

export interface StockIndexInput {
  robinhood: readonly { ticker: string; name: string; address: string }[];
  listed: readonly ListedToken[];
  bstocks: readonly BStocksSymbol[];
  bstocksFound?: readonly { address: string; symbol: string; name: string }[];
}

export const US_EXCHANGES = new Set(['NYSE', 'NASDAQ', 'ARCA', 'BATS', 'AMEX']);

/** The company part of an issuer's token name. */
export function companyName(name: string): string {
  return name
    .replace(/\s*•\s*Robinhood Token\s*$/u, '')
    .replace(/\s*\(Ondo Tokenized\)\s*$/u, '')
    .replace(/\s+xStock\s*$/u, '')
    .trim();
}

export function buildStockIndex(i: StockIndexInput): {
  stocks: Map<string, Stock>;
  /** US tickers whose issuers give different ISINs. */
  isinMismatches: string[];
  unmapped: { issuer: IssuerId; symbol: string; reason: string }[];
} {
  const stocks = new Map<string, Stock>();
  const isins = new Map<string, { issuer: IssuerId; symbol: string; isin: string }[]>();
  const unmapped: { issuer: IssuerId; symbol: string; reason: string }[] = [];

  const add = (ticker: string, name: string, isin: string | null, token: StockToken) => {
    const key = stockKey(ticker);
    // A row with no US ticker (Ondo's USDon, ticker "-") is not a stock: no page, no row, no link.
    if (key === '') {
      unmapped.push({ issuer: token.issuer, symbol: token.symbol, reason: 'no US ticker' });
      return;
    }
    let stock = stocks.get(key);
    if (!stock) stocks.set(key, (stock = { key, ticker, name, isin: null, tokens: [] }));
    if (isin) isins.set(key, [...(isins.get(key) ?? []), { issuer: token.issuer, symbol: token.symbol, isin }]);
    stock.tokens.push(token);
  };
  const listedToken = (t: ListedToken): StockToken => ({ issuer: t.issuer, symbol: t.symbol, chain_ids: t.chain_ids, address: t.address, basis: 'published-list', page: `/t/${t.address}` });

  for (const r of i.robinhood) {
    add(r.ticker, companyName(r.name), null, { issuer: 'robinhood', symbol: r.ticker, chain_ids: [4663], address: r.address.toLowerCase(), basis: 'registry', page: `/t/${r.ticker}` });
  }
  const noExchange: ListedToken[] = [];
  for (const t of i.listed) {
    if (!t.underlying) {
      unmapped.push({ issuer: t.issuer, symbol: t.symbol, reason: 'no underlying stock' });
    } else if (t.issuer === 'ondo' || (t.exchange && US_EXCHANGES.has(t.exchange))) {
      // Ondo lists US stocks and ETFs only.
      add(t.underlying, companyName(t.name), t.underlying_isin, listedToken(t));
    } else if (!t.exchange) {
      noExchange.push(t);
    } else {
      unmapped.push({ issuer: t.issuer, symbol: t.symbol, reason: `listed on ${t.exchange}` });
    }
  }
  // An asset whose exchange is not given joins only a stock another issuer already lists.
  for (const t of noExchange) {
    const stock = stocks.get(stockKey(t.underlying!));
    if (stock) add(t.underlying!, stock.name, t.underlying_isin, listedToken(t));
    else unmapped.push({ issuer: t.issuer, symbol: t.symbol, reason: 'no exchange given' });
  }
  for (const b of i.bstocks) {
    add(b.underlying, stocks.get(stockKey(b.underlying))?.name ?? b.underlying, null, { issuer: 'bstocks', symbol: b.symbol, chain_ids: [56], address: null, basis: 'published-list', page: null });
  }
  // bStocks' symbols are the US ticker with a B suffix (TSLAB, BRK.BB); the found contracts are no list.
  for (const f of i.bstocksFound ?? []) {
    if (!f.symbol.endsWith('B') || f.symbol.length < 2) {
      unmapped.push({ issuer: 'bstocks', symbol: f.symbol, reason: 'no B suffix' });
      continue;
    }
    const underlying = f.symbol.slice(0, -1);
    add(underlying, stocks.get(stockKey(underlying))?.name ?? f.name, null, { issuer: 'bstocks', symbol: f.symbol, chain_ids: [56], address: f.address.toLowerCase(), basis: 'found-on-chain', page: null });
  }

  const order = (t: StockToken) => ISSUER_IDS.indexOf(t.issuer);
  const isinMismatches: string[] = [];
  for (const s of stocks.values()) {
    s.tokens = s.tokens.map((t, n) => ({ t, n })).sort((a, b) => order(a.t) - order(b.t) || a.n - b.n).map((x) => x.t);
    // One ISIN per issuer row; xStocks gives the underlying's exchange with it, so its ISIN is shown.
    const given = [...new Map((isins.get(s.key) ?? []).map((g) => [`${g.issuer} ${g.symbol}`, g])).values()];
    s.isin = given.find((g) => g.issuer === 'xstocks')?.isin ?? given[0]?.isin ?? null;
    if (new Set(given.map((g) => g.isin)).size > 1) isinMismatches.push(`${s.key}: ${given.map((g) => `${g.issuer} ${g.symbol} ${g.isin}`).join(', ')}`);
  }
  return { stocks, isinMismatches, unmapped };
}

let index: Map<string, Stock> | null = null;

/** Every US-listed stock any issuer lists, by stock key. Built on first use. */
export function stockIndex(): ReadonlyMap<string, Stock> {
  index ??= buildStockIndex({ robinhood: REGISTRY, listed: listedTokens(), bstocks: bstocksSymbols(), bstocksFound: bstocksFound() }).stocks;
  return index;
}

export function stockByKey(ticker: string): Stock | undefined {
  return stockIndex().get(stockKey(ticker));
}

let byAddress: Map<string, Stock> | null = null;

/**
 * The stock page a published token belongs to, by its address. Through the index, not the token's
 * ticker: a token of a stock listed outside the US (xStocks AI.FRx, Air Liquide, underlying "AIP")
 * belongs to no stock page even when a US stock has that ticker (AIP, Arteris).
 */
export function stockOfToken(address: string): Stock | undefined {
  if (!byAddress) {
    byAddress = new Map();
    for (const s of stockIndex().values()) for (const t of s.tokens) if (t.address) byAddress.set(t.address.toLowerCase(), s);
  }
  return byAddress.get(address.toLowerCase());
}

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Stocks whose company name has a word starting with each word of the query. */
export function stocksByName(query: string, index: ReadonlyMap<string, Stock> = stockIndex()): Stock[] {
  const q = words(query);
  if (q.length === 0) return [];
  return [...index.values()].filter((s) => {
    const w = words(s.name);
    return q.every((x) => w.some((y) => y.startsWith(x)));
  });
}

/** The stock a param names in `index`: its key in any spelling, else, with `names`, the one stock whose
 * name the param names (stocksByName, the site search's rule). */
export function findStock(param: string, index: ReadonlyMap<string, Stock> = stockIndex(), names = true): { stock: Stock; byName: boolean } | undefined {
  const byKey = index.get(stockKey(param));
  if (byKey) return { stock: byKey, byName: false };
  if (!names) return undefined;
  const named = stocksByName(param, index);
  return named.length === 1 ? { stock: named[0]!, byName: true } : undefined;
}
