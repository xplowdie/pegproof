import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import { marketTick, MARKET_INPUT_SQL, MARKET_UA } from '../src/market-store.js';
import { PRICES_URL, URL_MAX, type B20Market } from '../src/core/market.js';

const db = (env as { DB: D1Database }).DB;
const NVDA = '0xb2000000000000000000000000000000000000a1';
const AAPL = '0xb2000000000000000000000000000000000000a2';
const OFF = '0xb2000000000000000000000000000000000000a3';
const WAD = '1000000000000000000';
const T9 = '2026-12-03T09:00:00.000Z';
const AT = '2026-12-03T08:55:00.000Z';
const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);

async function token(address: string, symbol: string, off = false) {
  await db
    .prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, first_seen_at, last_listed_at) VALUES (?, ?, ?, 8, 'x', ?)")
    .bind(address, symbol, `${symbol} name`, off ? '' : 'x')
    .run();
  if (off) await db.prepare("INSERT INTO b20_off_list (address, creator, created_block, found_at) VALUES (?, '0x01', 1, 'x')").bind(address).run();
}

async function state(address: string, block: number, iso: string, supply: string) {
  await db
    .prepare('INSERT INTO b20_state (address, block, block_time, total_supply, ui_multiplier, new_ui_multiplier, effective_at) VALUES (?, ?, ?, ?, ?, ?, 0)')
    .bind(address, block, unix(iso), supply, WAD, WAD)
    .run();
}

/** DefiLlama's answer for `prices` (address → price), every price updated at `at`. */
const llama = (prices: Record<string, number>, at = AT) => ({
  coins: Object.fromEntries(Object.entries(prices).map(([a, price]) => [`base:${a}`, { decimals: 8, symbol: 'X', price, timestamp: unix(at), confidence: 0.99 }])),
});

/** A fetch that answers each URL with `answer(url)` and records each call's URL and user agent. */
function stub(answer: (url: string) => Response | Promise<Response>) {
  const calls: { url: string; ua: string | null }[] = [];
  const fetchFn = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), ua: new Headers(init?.headers).get('user-agent') });
    return answer(String(url));
  }) as typeof fetch;
  return { fetchFn, calls };
}
const ok = (prices: Record<string, number>, at?: string) => () => Response.json(llama(prices, at));
const busy = () => new Response('busy', { status: 503 });

async function market(): Promise<B20Market> {
  const row = await db.prepare('SELECT json FROM b20_market WHERE id = 1').first<{ json: string }>();
  return JSON.parse(row!.json) as B20Market;
}
const meta = async (key: string) => (await db.prepare('SELECT value FROM b20_meta WHERE key = ?').bind(key).first<{ value: string }>())?.value ?? null;

describe('marketTick', () => {
  beforeEach(async () => {
    await applySchema(db);
    await token(NVDA, 'NVDAc');
    await token(AAPL, 'AAPLc');
    await token(OFF, 'OFFc', true);
    await state(NVDA, 100, '2026-11-20T00:00:00.000Z', '100000000');
    await state(NVDA, 200, '2026-12-02T00:00:00.000Z', '110000000');
    await state(AAPL, 100, '2026-11-20T00:00:00.000Z', '200000000');
    await state(OFF, 100, '2026-11-20T00:00:00.000Z', '900000000');
  });

  it("reads DefiLlama for the listed tokens' addresses with its own user agent, then stores the market row and the day", async () => {
    const s = stub(ok({ [NVDA]: 150, [AAPL]: 10, [OFF]: 1 }));
    expect(await marketTick(db, s.fetchFn, T9)).toBe('built');
    expect(s.calls).toEqual([{ url: `${PRICES_URL}base:${NVDA},base:${AAPL}`, ua: MARKET_UA }]);
    expect(MARKET_UA).toBe('pegproof-b20/1 (+https://pegproof.com)');
    const m = await market();
    expect([m.version, m.source]).toEqual([2, 'DefiLlama']);
    // The off-list token is not Coinbase's: absent, whatever its price.
    expect(m.rows.map((r) => [r.symbol, r.usd, r.price_at])).toEqual([['NVDAc', 165, AT], ['AAPLc', 20, AT]]);
    expect([m.total_usd, m.priced, m.tokens, m.prices_read_at]).toEqual([185, 2, 2, T9]);
    const day = await db.prepare('SELECT day, total_usd, priced, tokens, built_at FROM b20_market_daily').all();
    expect(day.results).toEqual([{ day: '2026-12-03', total_usd: 185, priced: 2, tokens: 2, built_at: T9 }]);
    expect([await meta('market_ok_at'), await meta('market_error')]).toEqual([T9, '']);
  });

  it("a refusal keeps the status and the start of DefiLlama's answer in market_error", async () => {
    const body = '{"error":"URL too long: 11343 chars (max 9000 on this tier)."}' + ' '.repeat(400);
    await marketTick(db, stub(() => new Response(body, { status: 414 })).fetchFn, T9);
    const error = (await meta('market_error'))!;
    expect(error).toMatch(/^DefiLlama HTTP 414: \{"error":"URL too long: 11343 chars/);
    expect(error.length).toBeLessThanOrEqual(200);
    expect(await meta('market_ok_at')).toBeNull();
  });

  it('a token DefiLlama stops returning keeps its last price, counted until it is 72 hours old', async () => {
    await marketTick(db, stub(ok({ [NVDA]: 150, [AAPL]: 10 })).fetchFn, T9);
    await marketTick(db, stub(ok({ [NVDA]: 160 }, '2026-12-03T09:55:00.000Z')).fetchFn, '2026-12-03T10:00:00.000Z');
    let m = await market();
    expect(m.rows.map((r) => [r.symbol, r.price_usd, r.price_at, r.stale, r.usd])).toEqual([
      ['NVDAc', 160, '2026-12-03T09:55:00.000Z', false, 176],
      ['AAPLc', 10, AT, false, 20],
    ]);
    const LATE = '2026-12-06T09:00:00.000Z';
    await marketTick(db, stub(ok({ [NVDA]: 170 }, '2026-12-06T08:55:00.000Z')).fetchFn, LATE);
    m = await market();
    expect(m.rows.find((r) => r.symbol === 'AAPLc')).toMatchObject({ price_usd: 10, price_at: AT, stale: true, usd: null });
    expect([m.priced, m.prices_read_at]).toEqual([1, LATE]);
  });

  it("the CoinGecko row (version 1) carries no price into the first DefiLlama build", async () => {
    const v1 = { version: 1, built_at: T9, source: 'CoinGecko', prices_read_at: T9, total_usd: 1500, priced: 1, tokens: 2, ambiguous: [],
      rows: [{ address: NVDA, symbol: 'NVDAc', name: 'NVDAc name', decimals: 8, supply: '110000000', multiplier: WAD, supply_7d_ago: null, supply_30d_ago: null,
        change_7d_pct: null, change_30d_pct: null, price_usd: 150, price_at: AT, stale: false, usd: 165 }] };
    await db.prepare("INSERT INTO b20_market (id, json, built_at) VALUES (1, ?, ?)").bind(JSON.stringify(v1), T9).run();
    await marketTick(db, stub(busy).fetchFn, '2026-12-03T10:00:00.000Z');
    const m = await market();
    expect([m.version, m.priced, m.total_usd, m.prices_read_at]).toEqual([2, 0, null, null]);
  });

  /** Enough listed tokens besides NVDAc and AAPLc that their addresses pass URL_MAX: two URLs. */
  async function manyTokens(): Promise<Record<string, number>> {
    const many = Array.from({ length: 200 }, (_, i) => `0xb2${(0x100 + i).toString(16).padStart(38, '0')}`);
    await db.batch(
      many.flatMap((a, i) => [
        db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, first_seen_at, last_listed_at) VALUES (?, ?, 'n', 8, 'x', 'x')").bind(a, `T${i}c`),
        db.prepare('INSERT INTO b20_state (address, block, block_time, total_supply, ui_multiplier, new_ui_multiplier, effective_at) VALUES (?, 1, ?, ?, ?, ?, 0)').bind(a, unix('2026-11-20T00:00:00.000Z'), '100000000', WAD, WAD),
      ])
    );
    return Object.fromEntries([NVDA, AAPL, ...many].map((a) => [a, 1]));
  }
  const NEXT = '2026-12-03T10:00:00.000Z';
  /** Answers the first URL with every token at 999, and the second with `second`. */
  const firstNew = (firstUrl: string, all: Record<string, number>, second: () => Response) =>
    stub((url) => (url === firstUrl ? Response.json(llama(Object.fromEntries(Object.keys(all).map((a) => [a, 999])), '2026-12-03T09:55:00.000Z')) : second()));
  async function unchanged(error: string) {
    const m = await market();
    expect(m.rows.every((r) => r.price_usd === 1 && r.price_at === AT)).toBe(true);
    expect([m.prices_read_at, await meta('market_ok_at')]).toEqual([T9, T9]);
    expect(await meta('market_error')).toContain(error);
  }

  it('a read in several URLs counts only when every part succeeds', async () => {
    const all = await manyTokens();
    const first = stub(ok(all));
    await marketTick(db, first.fetchFn, T9);
    expect(first.calls).toHaveLength(2);
    expect(first.calls.every((c) => c.url.length <= URL_MAX)).toBe(true);
    expect((await market()).priced).toBe(202);
    // Next hour: the first part answers with new prices, the second is refused. Nothing of it counts.
    await marketTick(db, firstNew(first.calls[0]!.url, all, busy).fetchFn, NEXT);
    await unchanged('503');
  });

  it('a part answering 200 without a coins object fails the whole read', async () => {
    const all = await manyTokens();
    const first = stub(ok(all));
    await marketTick(db, first.fetchFn, T9);
    await marketTick(db, firstNew(first.calls[0]!.url, all, () => Response.json({ error: 'rate limited' })).fetchFn, NEXT);
    await unchanged('DefiLlama answered without prices: {"error":"rate limited"}');
  });

  it('a part with no price for tokens it priced before fails the whole read', async () => {
    const all = await manyTokens();
    const first = stub(ok(all));
    await marketTick(db, first.fetchFn, T9);
    await marketTick(db, firstNew(first.calls[0]!.url, all, () => Response.json({ coins: {} })).fetchFn, NEXT);
    await unchanged('DefiLlama returned no price for tokens it priced before');
  });

  it('a part with no price, none of whose tokens had a counted price, is a valid read', async () => {
    const all = await manyTokens();
    const probe = stub(ok(all));
    await marketTick(db, probe.fetchFn, T9);
    await db.prepare('DELETE FROM b20_market').run();
    await db.prepare('DELETE FROM b20_meta').run();
    const asked = (url: string) => Object.fromEntries(url.slice(PRICES_URL.length).split(',').map((c) => [c.slice('base:'.length), 1]));
    const s = stub((url) => (url === probe.calls[0]!.url ? Response.json(llama(asked(url))) : Response.json({ coins: {} })));
    await marketTick(db, s.fetchFn, NEXT);
    const m = await market();
    expect([await meta('market_ok_at'), await meta('market_error'), m.prices_read_at]).toEqual([NEXT, '', NEXT]);
    expect(m.priced).toBeGreaterThan(0);
    expect(m.priced).toBeLessThan(202);
  });

  it('after a success, the rest of the UTC hour is skipped without a fetch; the next hour reads again', async () => {
    const s = stub(ok({ [NVDA]: 150 }));
    await marketTick(db, s.fetchFn, T9);
    expect(await marketTick(db, s.fetchFn, '2026-12-03T09:50:00.000Z')).toBe('skipped');
    expect(s.calls).toHaveLength(1);
    expect(await marketTick(db, s.fetchFn, '2026-12-03T10:00:00.000Z')).toBe('built');
    expect(s.calls).toHaveLength(2);
  });

  it('after a failure, the next tick in the same hour tries again', async () => {
    const s = stub(() => new Response('slow down', { status: 429 }));
    await marketTick(db, s.fetchFn, T9);
    await marketTick(db, s.fetchFn, '2026-12-03T09:10:00.000Z');
    expect(s.calls).toHaveLength(2);
  });

  for (const [what, answer] of [
    ['a thrown fetch', () => Promise.reject(new TypeError('network down'))],
    ['a 503', () => new Response('busy', { status: 503 })],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 })],
    ['no coins', () => Response.json({ coins: {} })],
  ] as const) {
    it(`${what} keeps the earlier prices, sets market_error and still rebuilds the row`, async () => {
      await marketTick(db, stub(ok({ [NVDA]: 150 })).fetchFn, T9);
      const LATER = '2026-12-03T10:00:00.000Z';
      expect(await marketTick(db, stub(answer).fetchFn, LATER)).toBe('built');
      const m = await market();
      expect([m.built_at, m.prices_read_at, m.rows[0]!.usd]).toEqual([LATER, T9, 165]);
      expect(await meta('market_error')).not.toBe('');
      expect(await meta('market_ok_at')).toBe(T9);
    });
  }

  it('market_error is cleared by the next success', async () => {
    await marketTick(db, stub(() => new Response('busy', { status: 503 })).fetchFn, T9);
    expect(await meta('market_error')).toContain('503');
    await marketTick(db, stub(ok({ [NVDA]: 150 })).fetchFn, '2026-12-03T09:10:00.000Z');
    expect(await meta('market_error')).toBe('');
  });

  it('a market_error is at most 200 characters', async () => {
    await marketTick(db, stub(() => Promise.reject(new Error('x'.repeat(500)))).fetchFn, T9);
    expect((await meta('market_error'))!.length).toBeLessThanOrEqual(200);
  });

  it("the day's row is overwritten within the day: one row, the last build", async () => {
    await marketTick(db, stub(ok({ [NVDA]: 150 })).fetchFn, T9);
    await marketTick(db, stub(ok({ [NVDA]: 200 })).fetchFn, '2026-12-03T10:00:00.000Z');
    const rows = (await db.prepare('SELECT day, total_usd, built_at FROM b20_market_daily').all<{ day: string; total_usd: number; built_at: string }>()).results;
    expect(rows.map((r) => [r.day, r.built_at])).toEqual([['2026-12-03', '2026-12-03T10:00:00.000Z']]);
    expect(rows[0]!.total_usd).toBeCloseTo(220, 6);
  });

  it('a day with no priced token stores no total, never $0', async () => {
    await marketTick(db, stub(() => new Response('busy', { status: 503 })).fetchFn, T9);
    const row = await db.prepare('SELECT total_usd, priced FROM b20_market_daily').first();
    expect(row).toEqual({ total_usd: null, priced: 0 });
  });

  it('MARKET_INPUT_SQL: the latest supply, the supply in force 7 and 30 days ago, listed tokens only', async () => {
    const now = unix('2026-12-03T00:00:00.000Z');
    const rows = (await db.prepare(MARKET_INPUT_SQL).bind(now - 7 * 86_400, now - 30 * 86_400).all()).results;
    expect(rows).toEqual([
      { address: NVDA, symbol: 'NVDAc', name: 'NVDAc name', decimals: 8, supply: '110000000', multiplier: WAD, supply_7d_ago: '100000000', supply_30d_ago: null },
      { address: AAPL, symbol: 'AAPLc', name: 'AAPLc name', decimals: 8, supply: '200000000', multiplier: WAD, supply_7d_ago: '200000000', supply_30d_ago: null },
    ].sort((a, b) => a.address.localeCompare(b.address)));
  });
});
