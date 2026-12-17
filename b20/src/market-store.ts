/**
 * The tick's market step: DefiLlama's prices of Coinbase's tokens, looked up by address once per UTC
 * hour, and the market row rebuilt from them and the stored supply history (src/core/market.ts). A
 * failed read keeps the earlier prices and is reported in meta market_error, never in last_error:
 * DefiLlama is not B20. Until a read succeeds in the hour, every tick tries again. The earlier prices
 * are the previous row's (carriedPrices): no table of their own. CoinGecko, read until 2026-12-04,
 * refused keyless reads from Workers (429), which share their IPs. Subrequests: 1 D1 read when skipped;
 * otherwise 3 D1 calls, one fetch per URL (2 for 236 tokens) and 1 D1 batch.
 */
import { buildMarket, carriedPrices, isStale, parseLlamaPrices, priceUrls, PRICES_URL, type MarketInputToken, type TokenPrice } from './core/market.js';

export const MARKET_UA = 'pegproof-b20/1 (+https://pegproof.com)';
const TIMEOUT_MS = 15_000;
const DAY_S = 86_400;

/** Every listed token with its latest supply and multiplier, and the supply in force at ?1 (7 days
 * ago) and ?2 (30 days ago), unix seconds: the newest state row at or before then, null when none. */
export const MARKET_INPUT_SQL = `SELECT t.address, t.symbol, t.name, t.decimals,
  (SELECT s.total_supply FROM b20_state s WHERE s.address = t.address ORDER BY s.block DESC LIMIT 1) AS supply,
  (SELECT s.ui_multiplier FROM b20_state s WHERE s.address = t.address ORDER BY s.block DESC LIMIT 1) AS multiplier,
  (SELECT s.total_supply FROM b20_state s WHERE s.address = t.address AND s.block_time <= ?1 ORDER BY s.block DESC LIMIT 1) AS supply_7d_ago,
  (SELECT s.total_supply FROM b20_state s WHERE s.address = t.address AND s.block_time <= ?2 ORDER BY s.block DESC LIMIT 1) AS supply_30d_ago
FROM b20_tokens t WHERE t.address NOT IN (SELECT address FROM b20_off_list) ORDER BY t.address`;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Every URL must answer, or the read fails as a whole: half a read would drop the other half's tokens
 * to their older prices while the read time moves on. A part that answers without a `coins` object
 * has not answered, and neither has one with no price where `counted` (the addresses counted in the
 * previous build) holds one of its tokens: an empty answer cannot be told from a lost one. */
async function readPrices(fetchFn: typeof fetch, addresses: readonly string[], counted: ReadonlySet<string>, nowMs: number): Promise<TokenPrice[]> {
  const parts = await Promise.all(
    priceUrls(addresses).map(async (url) => {
      const res = await fetchFn(url, { headers: { 'user-agent': MARKET_UA, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
      // The start of the answer says which limit refused the read.
      const said = text.replace(/\s+/g, ' ').trim().slice(0, 160);
      if (!res.ok) throw new Error(`DefiLlama HTTP ${res.status}${said ? `: ${said}` : ''}`);
      let prices: TokenPrice[] | null = null;
      try {
        prices = parseLlamaPrices(JSON.parse(text), nowMs);
      } catch {
        // Not JSON: no answer either.
      }
      if (prices === null) throw new Error(`DefiLlama answered without prices: ${said}`);
      const asked = url.slice(PRICES_URL.length).split(',').map((coin) => coin.slice('base:'.length));
      if (prices.length === 0 && asked.some((a) => counted.has(a))) throw new Error('DefiLlama returned no price for tokens it priced before');
      return prices;
    })
  );
  const prices = parts.flat();
  if (prices.length === 0) throw new Error('DefiLlama returned no prices');
  return prices;
}

const upsertMeta = (db: D1Database, key: string, value: string) =>
  db.prepare('INSERT INTO b20_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value);

export async function marketTick(db: D1Database, fetchFn: typeof fetch, nowIso: string): Promise<'skipped' | 'built'> {
  const okAt = await db.prepare("SELECT value FROM b20_meta WHERE key = 'market_ok_at'").first<{ value: string }>();
  if (okAt?.value.slice(0, 13) === nowIso.slice(0, 13)) return 'skipped';

  const nowS = Math.floor(Date.parse(nowIso) / 1000);
  const [inputs, previous] = await Promise.all([
    db.prepare(MARKET_INPUT_SQL).bind(nowS - 7 * DAY_S, nowS - 30 * DAY_S).all<MarketInputToken>(),
    db.prepare('SELECT json FROM b20_market WHERE id = 1').first<{ json: string }>(),
  ]);
  const tokens = inputs.results ?? [];
  const carried = carriedPrices(previous?.json ?? null);
  const nowMs = Date.parse(nowIso);
  const counted = new Set(carried.prices.filter((p) => !isStale(p.price_at, nowMs)).map((p) => p.address));

  let fresh: TokenPrice[] | null = null;
  let error = '';
  try {
    fresh = await readPrices(fetchFn, tokens.map((t) => t.address), counted, nowMs);
  } catch (e) {
    error = message(e).slice(0, 200);
  }

  const prices = new Map(carried.prices.map((p) => [p.address, p]));
  for (const p of fresh ?? []) prices.set(p.address, p);
  const market = buildMarket(tokens, [...prices.values()], fresh ? nowIso : carried.read_at, nowIso);

  await db.batch([
    db.prepare('INSERT INTO b20_market (id, json, built_at) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET json = ?1, built_at = ?2').bind(JSON.stringify(market), nowIso),
    db
      .prepare(
        `INSERT INTO b20_market_daily (day, total_usd, priced, tokens, built_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(day) DO UPDATE SET total_usd = ?2, priced = ?3, tokens = ?4, built_at = ?5`
      )
      .bind(nowIso.slice(0, 10), market.total_usd, market.priced, market.tokens, nowIso),
    upsertMeta(db, 'market_error', error),
    ...(fresh ? [upsertMeta(db, 'market_ok_at', nowIso)] : []),
  ]);
  return 'built';
}
