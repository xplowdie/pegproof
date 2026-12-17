/**
 * Coinbase's market row: each listed token's value estimate, DefiLlama's price × the supply read on
 * Base, with its 7- and 30-day supply changes. Pure: the store (src/market-store.ts) reads the inputs
 * and writes the row; the api reads it with MARKET_READ_SQL (spec 2026-12-03-coinbase-value-design,
 * amendment 2026-12-04).
 *
 * DefiLlama prices one token, looked up by its address on Base, so the multiplier is already in the
 * price and value = price × raw supply / 10^decimals (SNDKc, ×8: $759.70 a token at DefiLlama, $770.04
 * at Robinhood's Chainlink feed on 2026-12-04).
 */

/** 2 from DefiLlama (2026-12-04); 1 was CoinGecko's, matched by symbol. */
export const MARKET_VERSION = 2;

/** DefiLlama's current prices, keyless: `base:<address>` comma-separated after it. */
export const PRICES_URL = 'https://coins.llama.fi/prices/current/';

/** DefiLlama's free tier refuses a URL longer than this (2026-12-04): the addresses are split. */
export const URL_MAX = 9000;

/** A price DefiLlama last updated longer ago than this is not counted: the page says so instead of a value. */
export const STALE_AFTER_MS = 72 * 3_600_000;

/** A price timestamped further ahead of the read than this is dropped: it would never age out
 * (a millisecond timestamp read as seconds lands in year 58894). */
export const FUTURE_SKEW_MS = 3_600_000;

const WAD = 10n ** 18n;

export interface TokenPrice {
  /** Lower-case. */
  address: string;
  price_usd: number;
  /** DefiLlama's own update time. */
  price_at: string;
}

/** The URLs that ask DefiLlama for every address, each at most URL_MAX characters, in order. */
export function priceUrls(addresses: readonly string[]): string[] {
  const urls: string[] = [];
  let url = '';
  for (const a of addresses) {
    const coin = `base:${a.toLowerCase()}`;
    if (url && url.length + 1 + coin.length > URL_MAX) {
      urls.push(url);
      url = '';
    }
    url = url ? `${url},${coin}` : PRICES_URL + coin;
  }
  return url ? [...urls, url] : urls;
}

const BASE_COIN = /^base:(0x[0-9a-f]{40})$/i;

/** DefiLlama's `coins` with a Base address, a finite price above zero and a time that is a date no
 * later than FUTURE_SKEW_MS after `nowMs`; anything else is dropped. null when the body has no `coins`
 * object: not an answer (an error body can come with HTTP 200), unlike an empty one. */
export function parseLlamaPrices(body: unknown, nowMs: number): TokenPrice[] | null {
  const coins = body && typeof body === 'object' ? (body as { coins?: unknown }).coins : undefined;
  if (!coins || typeof coins !== 'object' || Array.isArray(coins)) return null;
  const out: TokenPrice[] = [];
  for (const [key, coin] of Object.entries(coins)) {
    const address = BASE_COIN.exec(key)?.[1];
    if (!address || !coin || typeof coin !== 'object') continue;
    const { price, timestamp } = coin as Record<string, unknown>;
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0 || typeof timestamp !== 'number') continue;
    const at = new Date(timestamp * 1000);
    if (Number.isNaN(at.getTime()) || at.getTime() > nowMs + FUTURE_SKEW_MS) continue;
    out.push({ address: address.toLowerCase(), price_usd: price, price_at: at.toISOString() });
  }
  return out;
}

export interface MarketInputToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  /** Raw supply at the latest state read; null before the token's first read. */
  supply: string | null;
  multiplier: string | null;
  supply_7d_ago: string | null;
  supply_30d_ago: string | null;
}

export interface B20MarketToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  supply: string | null;
  multiplier: string | null;
  supply_7d_ago: string | null;
  supply_30d_ago: string | null;
  change_7d_pct: number | null;
  change_30d_pct: number | null;
  price_usd: number | null;
  price_at: string | null;
  /** A price older than STALE_AFTER_MS: not counted (kept in the CSV with its date). */
  stale: boolean;
  /** Value estimate in US dollars; null when there is no price, a stale one, or no supply. Never 0. */
  usd: number | null;
}

export interface B20Market {
  version: 2;
  built_at: string;
  source: 'DefiLlama';
  /** The latest successful DefiLlama read the prices come from. */
  prices_read_at: string | null;
  /** Null when no token is priced: never a total of $0. */
  total_usd: number | null;
  priced: number;
  tokens: number;
  /** Value descending; unpriced after, by shares descending; then symbol. */
  rows: B20MarketToken[];
}

/** The api's read: the market row and the daily totals as [[day, total_usd], …], in one statement. */
export const MARKET_READ_SQL = `SELECT (SELECT json FROM b20_market WHERE id = 1) AS json,
       (SELECT json_group_array(json_array(day, total_usd)) FROM (SELECT day, total_usd FROM b20_market_daily ORDER BY day)) AS daily`;

export interface MarketReadRow {
  json: string | null;
  daily: string | null;
}

function changePct(now: string | null, then: string | null): number | null {
  if (now === null || then === null || then === '0') return null;
  const before = Number(BigInt(then));
  return ((Number(BigInt(now)) - before) / before) * 100;
}

const scale = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;

/** A price DefiLlama last updated at `priceAt` is not counted at `nowMs` when older than STALE_AFTER_MS,
 * or when the time does not parse: the rule fails closed. */
export function isStale(priceAt: string, nowMs: number): boolean {
  return !(nowMs - Date.parse(priceAt) <= STALE_AFTER_MS);
}

function sharesOf(t: Pick<MarketInputToken, 'supply' | 'multiplier' | 'decimals'>): number {
  if (t.supply === null) return -1;
  return scale((BigInt(t.supply) * BigInt(t.multiplier ?? WAD.toString())) / WAD, t.decimals);
}

/** `prices`: the latest known price per address (fresh or carried); `pricesReadAt`: the read they come from. */
export function buildMarket(tokens: readonly MarketInputToken[], prices: readonly TokenPrice[], pricesReadAt: string | null, nowIso: string): B20Market {
  const byAddress = new Map(prices.map((p) => [p.address.toLowerCase(), p]));
  const now = Date.parse(nowIso);
  const rows = tokens.map((t): B20MarketToken => {
    const p = byAddress.get(t.address.toLowerCase());
    const stale = p !== undefined && isStale(p.price_at, now);
    const usd = p && !stale && t.supply !== null && t.supply !== '0' ? p.price_usd * scale(BigInt(t.supply), t.decimals) : null;
    return {
      address: t.address,
      symbol: t.symbol,
      name: t.name,
      decimals: t.decimals,
      supply: t.supply,
      multiplier: t.multiplier,
      supply_7d_ago: t.supply_7d_ago,
      supply_30d_ago: t.supply_30d_ago,
      change_7d_pct: changePct(t.supply, t.supply_7d_ago),
      change_30d_pct: changePct(t.supply, t.supply_30d_ago),
      price_usd: p?.price_usd ?? null,
      price_at: p?.price_at ?? null,
      stale,
      usd,
    };
  });
  return { version: MARKET_VERSION, built_at: nowIso, source: 'DefiLlama', prices_read_at: pricesReadAt, ...ordered(rows), tokens: tokens.length };
}

/** Rows by value descending, then the unpriced by shares descending, then symbol; with their total
 * (null when none is priced, never $0) and the count priced. */
function ordered(rows: B20MarketToken[]): Pick<B20Market, 'rows' | 'total_usd' | 'priced'> {
  const shares = new Map(rows.map((r) => [r, sharesOf(r)]));
  rows.sort((a, b) => {
    if (a.usd !== null && b.usd !== null) return b.usd - a.usd || a.symbol.localeCompare(b.symbol);
    if (a.usd !== null) return -1;
    if (b.usd !== null) return 1;
    return shares.get(b)! - shares.get(a)! || a.symbol.localeCompare(b.symbol);
  });
  const priced = rows.filter((r) => r.usd !== null);
  return { rows, total_usd: priced.length > 0 ? priced.reduce((s, r) => s + (r.usd as number), 0) : null, priced: priced.length };
}

/** The market row as of `nowMs`: the 72-hour rule applied again where it is read, so a row the Worker
 * has not rebuilt since (an outage) counts no price that has aged past it. The row itself when none has. */
export function marketAsOf(m: B20Market, nowMs: number): B20Market {
  const aged = (r: B20MarketToken) => r.usd !== null && r.price_at !== null && isStale(r.price_at, nowMs);
  if (!m.rows.some(aged)) return m;
  return { ...m, ...ordered(m.rows.map((r) => (aged(r) ? { ...r, stale: true, usd: null } : r))) };
}

/** The prices the previous build used, stale ones too, and the read they come from: what the next
 * build starts from, so a token DefiLlama stops returning keeps its last price until it ages out.
 * Nothing from a row of another version (version 1 was CoinGecko's) or one that does not parse. */
export function carriedPrices(json: string | null): { prices: TokenPrice[]; read_at: string | null } {
  const none = { prices: [], read_at: null };
  try {
    const m = JSON.parse(json ?? 'null') as Partial<B20Market> | null;
    if (!m || m.version !== MARKET_VERSION || !Array.isArray(m.rows)) return none;
    const prices = m.rows.flatMap((r) =>
      typeof r.price_usd === 'number' && typeof r.price_at === 'string' ? [{ address: r.address.toLowerCase(), price_usd: r.price_usd, price_at: r.price_at }] : []
    );
    return { prices, read_at: typeof m.prices_read_at === 'string' ? m.prices_read_at : null };
  } catch {
    return none;
  }
}
