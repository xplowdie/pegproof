import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import app from '../src/index.js';
import { __resetLedgerCacheForTest, paidRoutesApp as handlersApp, tokenRoute } from '../src/paid-routes.js';
import * as paid from '../src/paid-routes.js';
import { REGISTRY } from '../src/registry.gen.js';
import { Hono } from 'hono';
import { facilitatorCalls, paymentRequiredOf } from './helpers/x402.js';
import { __resetX402ForTest, isPaidPath, paidRoutes } from '../src/x402-gate.js';

// The gate refuses to quote without a valid PAY_TO_ADDRESS (a secret, unset in tests): an all-lowercase
// address passes its EIP-55 check (x402-gate.ts); 0x…dead is the conventional burn placeholder.
const PAY_TO_ADDRESS_FIXTURE = '0x000000000000000000000000000000000000dead';
const env = { ...rawEnv, PAY_TO_ADDRESS: PAY_TO_ADDRESS_FIXTURE };

// The real registry's ADBE address: resolution uses the registry, so the D1 fixture must match it.
const ADBE_ADDRESS = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';

async function seedAdbeSummary(
  db: D1Database,
  overrides: Partial<{ events_24h: number; events_7d: number }> = {}
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'ADBE', 18, 'treasury', '[]')"
    )
    .bind(ADBE_ADDRESS)
    .run();
  await db
    .prepare(
      `INSERT INTO public_token_summary
         (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, treasury_balance,
          ui_multiplier, ledger_as_of_block, ledger_coverage_24h, ledger_coverage_7d, events_24h, events_7d,
          flags, updated_at)
       VALUES (1, 'ADBE', ?, 64000000, '2026-09-20T00:00:00.000Z', '1000000000000000000000',
               '500000000000000000000', '1000000000000000000', 64000000, 'complete', 'complete', ?, ?,
               '[]', '2026-09-20T00:00:00.000Z')`
    )
    .bind(ADBE_ADDRESS, overrides.events_24h ?? 3, overrides.events_7d ?? 10)
    .run();
}

async function seedEvent(db: D1Database, block: number, logIndex: number, txHash: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
       VALUES (1, ?, '0xblockhash', ?, ?, '0xfrom', '0xto', '1000000000000000000', 'mint')`
    )
    .bind(block, txHash, logIndex)
    .run();
}

const PAID = [
  '/api/v1/token/ADBE',
  '/api/v1/token/ADBE/events?limit=10',
  '/api/v1/incidents?limit=10',
  '/api/v1/snapshot/ADBE?block=64000000',
];

describe('x402 gate', () => {
  // A guardian trip left by another test would turn the expected 402 into a 503.
  beforeEach(() => __resetGuardianForTest());
  afterEach(() => {
    __resetGuardianForTest();
    // These requests build this isolate's payment gate.
    __resetX402ForTest();
  });

  beforeEach(async () => {
    await applySchema(env.DB);
    await seedAdbeSummary(env.DB);
  });

  it.each(PAID)('%s answers 402 without payment and leaks no data', async (path) => {
    const res = await app.fetch(new Request(`https://x${path}`), env);
    expect(res.status).toBe(402);
    const body = await res.text();
    expect(body).not.toContain('total_supply');
    expect(body).not.toContain('"data"');
    // The route description travels with every 402 (v2: in the PAYMENT-REQUIRED header): the pages'
    // words, never "copycat" or "UI multiplier".
    expect(body).not.toMatch(/copycat|impostor|UI multiplier/);
    expect(JSON.stringify(paymentRequiredOf(res))).not.toMatch(/copycat|impostor|UI multiplier/);
  });

  // On every route: a D1 read moved above the gate would land on one route at a time.
  it.each(PAID)('%s: a 402 costs no D1 statements (payment gate runs before any read)', async (path) => {
    const { proxy, counts } = budgetDb(env.DB);
    await app.fetch(new Request(`https://x${path}`), { ...env, DB: proxy });
    expect(counts.statements).toBe(0);
  });

  // x402 v2 compiles each pattern to an anchored regex, `:param` = one segment, so /token/ADBE/events
  // matches only the events pattern (checked below for every pattern). The price is read from the
  // 402's terms on every network offered (USDC, 6 decimals: $0.005 = 5000, $0.002 = 2000).
  it('no path matches two paid patterns, so their order in the table does not matter', () => {
    const patterns = Object.keys(paidRoutes('0x0000000000000000000000000000000000000000'));
    // The compilation @x402/core 2.28.0 applies (x402HTTPResourceServer.parseRoutePattern).
    const compiled = patterns.map((p) => new RegExp(`^${p.replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, '[^/]+').replace(/\//g, '\\/')}$`, 'is'));
    const samples = ['/api/v1/token/ADBE', '/api/v1/token/ADBE/events', '/api/v1/incidents', '/api/v1/snapshot/ADBE', '/api/v1/token/events', '/api/v1/token/snapshot', '/api/v1/snapshot/events'];
    for (const path of samples) {
      expect(compiled.filter((r) => r.test(path)).length, path).toBe(1);
      expect(isPaidPath(path)).toBe(true);
    }
  });

  it('price routing: /events is charged EVENTS_PRICE ($0.005), never TOKEN_PRICE ($0.002)', async () => {
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE/events'), env);
    expect(res.status).toBe(402);
    const terms = paymentRequiredOf(res);
    expect(terms.accepts.map((a: any) => a.amount)).toEqual(['5000', '5000']);
  });

  it('price routing: /token/{ticker} alone (no /events suffix) is charged TOKEN_PRICE ($0.002)', async () => {
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), env);
    expect(res.status).toBe(402);
    const terms = paymentRequiredOf(res);
    expect(terms.accepts.map((a: any) => a.amount)).toEqual(['2000', '2000']);
  });

  // A cached paid 200 would be served to the next caller without payment (a cache hit skips the gate).
  it.each(PAID)('%s is never written to the free-route cache, paid or not', async (path) => {
    await app.fetch(new Request(`https://x${path}`), env);
    const url = new URL(path, 'https://x');
    url.search = ''; // cacheKeyFor (index.ts) strips the query string before keying the cache
    const cached = await caches.default.match(url.toString());
    expect(cached).toBeUndefined();
  });
});

describe('paid route behaviour (payment gate bypassed via a bare Hono app with no x402 gate)', () => {
  // The routes mounted bare, without the x402 gate; the gate is covered above.
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('token route: 1 statement, <=3 rows (the summary, the tokens join, the full-history check), full envelope', async () => {
    await seedAdbeSummary(env.DB);
    const { proxy, counts } = budgetDb(env.DB);
    const res = await handlersApp.fetch(new Request('https://x/api/v1/token/ADBE'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const b = await res.json<any>();
    expect(b.data.ticker).toBe('ADBE');
    expect(b.ledger_coverage).toEqual({ h24: 'complete', d7: 'complete' });
    expect(Array.isArray(b.flags)).toBe(true);
    expect(counts.statements).toBe(1);
    // The LEFT JOIN on token_history_proof probes its primary key: one row even before the first check.
    expect(counts.rowsRead).toBeLessThanOrEqual(3);
  });

  // Asked "has this token's supply ever stopped matching?", an assistant read "no open flags" as "the
  // supply matches its full mint and burn history". The route says what the
  // hourly full-history check found, at which block and when, as /v1/series does for each token.
  it('token route carries the full-history check: status, diff, the block compared and when; null before the first check', async () => {
    await seedAdbeSummary(env.DB);
    const before = await (await handlersApp.fetch(new Request('https://x/api/v1/token/ADBE'), env)).json<any>();
    expect(before.data.history).toBeNull();
    await env.DB.prepare(
      "INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES (1, 63990000, '1000', '1000', '0', 'match', '2026-09-20T00:05:00.000Z')"
    ).run();
    const { proxy, counts } = budgetDb(env.DB);
    const b = await (await handlersApp.fetch(new Request('https://x/api/v1/token/ADBE'), { ...env, DB: proxy })).json<any>();
    expect(b.data.history).toEqual({ status: 'match', diff: '0', snap_block: 63990000, checked_at: '2026-09-20T00:05:00.000Z' });
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(3);
  });

  it('events route: keyset cursor round-trips and never repeats a row', async () => {
    await seedAdbeSummary(env.DB);
    // 5 events, one per block (100..104), log_index 0 — ORDER BY block DESC, log_index DESC
    // returns them 104, 103, 102, 101, 100.
    for (let i = 0; i < 5; i++) await seedEvent(env.DB, 100 + i, 0, `0xtx${i}`);

    const seen = new Set<number>();
    const pages: number[][] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const qs = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : '?limit=2';
      const res = await handlersApp.fetch(new Request(`https://x/api/v1/token/ADBE/events${qs}`), env);
      expect(res.status).toBe(200);
      const b = await res.json<any>();
      const blocks = b.data.events.map((e: any) => e.block as number);
      // disjoint from every earlier page
      for (const blk of blocks) {
        expect(seen.has(blk)).toBe(false);
        seen.add(blk);
      }
      // ordered by (block, log_index) DESC within the page
      for (let i = 1; i < blocks.length; i++) expect(blocks[i]).toBeLessThan(blocks[i - 1]);
      pages.push(blocks);
      cursor = b.data.next_cursor;
    }
    expect(pages).toEqual([[104, 103], [102, 101], [100]]);
    expect(cursor).toBeNull(); // the third (last) page's own next_cursor
  });

  it('a malformed cursor is a 400, never a 500', async () => {
    const res = await handlersApp.fetch(new Request('https://x/api/v1/token/ADBE/events?cursor=not-base64'), env);
    expect(res.status).toBe(400);
  });

  it('an empty cursor (?cursor=) is the first page, as if absent (never a 400 after payment)', async () => {
    await seedAdbeSummary(env.DB);
    await seedEvent(env.DB, 100, 0, '0xtxempty');
    const res = await handlersApp.fetch(new Request('https://x/api/v1/token/ADBE/events?limit=5&cursor='), env);
    expect(res.status).toBe(200);
    expect((await res.json<any>()).data.events.map((e: any) => e.block)).toEqual([100]);
  });

  it.each(['', ' ', '0x10', '1e3', '12.0', '-0'])('snapshot route: block=%j is a 400, never read as a number it does not spell', async (block) => {
    await seedAdbeSummary(env.DB);
    const res = await handlersApp.fetch(new Request(`https://x/api/v1/snapshot/ADBE?block=${encodeURIComponent(block)}`), env);
    expect(res.status).toBe(400);
  });

  it('limit above the cap is clamped, not rejected', async () => {
    await seedAdbeSummary(env.DB);
    await seedEvent(env.DB, 100, 0, '0xtxclamp');
    const res = await handlersApp.fetch(new Request('https://x/api/v1/token/ADBE/events?limit=5000'), env);
    expect(res.status).toBe(200);
    expect((await res.json<any>()).data.events.length).toBeLessThanOrEqual(100);
  });

  // An indexed DESC LIMIT page costs ~2 rows_read per row (~203 measured at the 100-row cap).
  it('events route: 2 statements, row cost roughly tracks 2x the page size', async () => {
    await seedAdbeSummary(env.DB);
    for (let i = 0; i < 20; i++) await seedEvent(env.DB, 200 + i, 0, `0xtxbudget${i}`);
    const { proxy, counts } = budgetDb(env.DB);
    const res = await handlersApp.fetch(new Request('https://x/api/v1/token/ADBE/events?limit=20'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect((await res.json<any>()).data.events.length).toBe(20);
    expect(counts.statements).toBe(2);
    expect(counts.rowsRead).toBeLessThanOrEqual(50);
  });

  // No duplicate tickers in the real registry, so the branch is tested with a fixture.
  it('an ambiguous ticker answers 200 with candidates, never a 404, never a guess', async () => {
    const fixture = [
      { ticker: 'DUP', name: 'First • Robinhood Token', address: '0x01', decimals: 18 },
      { ticker: 'DUP', name: 'Second • Robinhood Token', address: '0x02', decimals: 18 },
    ];
    const res = await tokenRoute(env, 'DUP', fixture);
    expect(res.status).toBe(200);
    const b = await res.json<any>();
    expect(b.data.candidates.length).toBe(2);
  });

  it('an unknown ticker answers 404 with suggestions', async () => {
    const res = await handlersApp.fetch(new Request('https://x/api/v1/token/ZZZZ'), env);
    expect(res.status).toBe(404);
    expect((await res.json<any>()).error).toMatch(/ZZZZ/);
  });

  it('incidents route: 2 statements (the feed, and the weakest token for the envelope), resolves ticker/address, respects the limit cap', async () => {
    __resetLedgerCacheForTest();
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'ADBE', 18, 'treasury', '[]')"
    )
      .bind(ADBE_ADDRESS)
      .run();
    for (let i = 0; i < 3; i++) {
      await env.DB.prepare(
        "INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (1, ?, 'rebaseline', 'x', 0)"
      )
        .bind(`2026-09-1${i}T00:00:00.000Z`)
        .run();
    }
    const { proxy, counts } = budgetDb(env.DB);
    const res = await handlersApp.fetch(new Request('https://x/api/v1/incidents?limit=2'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const b = await res.json<any>();
    expect(b.data.incidents.length).toBe(2);
    expect(b.data.incidents[0].ticker).toBe('ADBE');
    // The second statement reads the envelope's ledger fields, one row per summarised token (none here).
    expect(counts.statements).toBe(2);
    // Each incident costs its type-index entry, its row and the tokens join: 3 incidents measured 12.
    expect(counts.rowsRead).toBeLessThanOrEqual(15);
  });

  it('snapshot route: 2 statements, resolves the newest confirmed snapshot at or before the requested block', async () => {
    await seedAdbeSummary(env.DB);
    await env.DB.prepare(
      "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, '2026-09-18T00:00:00.000Z', 63000000, '0xa', '900', 1)"
    ).run();
    await env.DB.prepare(
      "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, '2026-09-19T00:00:00.000Z', 64000000, '0xb', '1000', 1)"
    ).run();
    // A newer but UNFINALIZED snapshot must never be served as the confirmed value.
    await env.DB.prepare(
      "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, '2026-09-20T00:00:00.000Z', 65000000, '0xc', '1100', 0)"
    ).run();
    const { proxy, counts } = budgetDb(env.DB);
    const res = await handlersApp.fetch(new Request('https://x/api/v1/snapshot/ADBE?block=65000000'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const b = await res.json<any>();
    expect(b.data.snapshot.block).toBe(64000000); // the newest FINALIZED snapshot <= 65000000
    expect(b.data.snapshot.total_supply).toBe('1000');
    expect(counts.statements).toBe(2);
    expect(counts.rowsRead).toBeLessThanOrEqual(6);
  });

  it('snapshot route: a missing "block" param is a 400, never a 500', async () => {
    const res = await handlersApp.fetch(new Request('https://x/api/v1/snapshot/ADBE'), env);
    expect(res.status).toBe(400);
  });

  it('snapshot route: no snapshot at or before the requested block answers 200 with a null snapshot, never a 404', async () => {
    await seedAdbeSummary(env.DB);
    const res = await handlersApp.fetch(new Request('https://x/api/v1/snapshot/ADBE?block=1'), env);
    expect(res.status).toBe(200);
    expect((await res.json<any>()).data.snapshot).toBeNull();
  });
});

// Fixed 2026-10-13: x402 v1 compiled its route patterns to regexes whose `.` stopped at a line
// terminator, while Hono's `[^/]+` param accepts one and resolveToken trims it away. An encoded
// terminator in the token param used to skip the gate and still resolve to a real token. Still run
// against the v2 gate (whose matcher would gate them anyway) and the layers behind it.
describe('paid surface fails closed on a non-canonical token param', () => {
  beforeEach(() => __resetGuardianForTest());
  afterEach(() => __resetGuardianForTest());

  beforeEach(async () => {
    await applySchema(env.DB);
    await seedAdbeSummary(env.DB);
    await seedEvent(env.DB, 63999999, 0, '0xtx1');
    await env.DB.prepare(
      "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, '2026-09-19T00:00:00.000Z', 64000000, '0xb', '1000', 1)"
    ).run();
  });

  const TERMINATORS = ['%0A', '%0D', '%E2%80%A8', '%E2%80%A9'];
  const IDS = ['ADBE', ADBE_ADDRESS];
  const ROUTES: Array<(p: string) => string> = [
    (p) => `/api/v1/token/${p}`,
    (p) => `/api/v1/token/${p}/events?limit=100`,
    (p) => `/api/v1/snapshot/${p}?block=64000000`,
  ];
  const VARIANTS: string[] = [];
  for (const t of TERMINATORS) {
    for (const id of IDS) {
      for (const route of ROUTES) {
        VARIANTS.push(route(`${id}${t}`)); // trailing
        VARIANTS.push(route(`${t}${id}`)); // leading
      }
    }
  }

  // One test per layer over all 48 variants (a D1 reset per variant would take minutes).
  it('every variant: never a 200 and never data, through the live app', async () => {
    const leaks: string[] = [];
    for (const path of VARIANTS) {
      const res = await app.fetch(new Request(`https://x${path}`), env);
      const body = await res.text();
      const okStatus = res.status === 402 || (res.status >= 400 && res.status < 500);
      if (!okStatus || /total_supply|"data"|"events"|"snapshot"/.test(body)) leaks.push(`${res.status} ${path}`);
    }
    expect(leaks).toEqual([]);
  });

  // (a) the handlers themselves refuse the param before resolution, even with no gate in front.
  it('every variant: the gate-free handler answers 400 with no data', async () => {
    const wrong: string[] = [];
    for (const path of VARIANTS) {
      const res = await handlersApp.fetch(new Request(`https://x${path}`), env);
      const body = await res.text();
      if (res.status !== 400 || body.includes('"data"')) wrong.push(`${res.status} ${path}`);
    }
    expect(wrong).toEqual([]);
  });

  it.each([' ADBE', 'ADBE ', 'AD BE', 'ADBE\t', '0x' + 'g'.repeat(40), ADBE_ADDRESS + '00', 'A'.repeat(17)])(
    'isCanonicalTokenParam rejects %j',
    (param) => {
      expect(paid.isCanonicalTokenParam(param)).toBe(false);
    }
  );

  it('isCanonicalTokenParam accepts every real registry ticker and address, any case', () => {
    for (const e of REGISTRY) {
      expect(paid.isCanonicalTokenParam(e.ticker)).toBe(true);
      expect(paid.isCanonicalTokenParam(e.ticker.toLowerCase())).toBe(true);
      expect(paid.isCanonicalTokenParam(e.address)).toBe(true);
      expect(paid.isCanonicalTokenParam(e.address.toUpperCase().replace('0X', '0x'))).toBe(true);
    }
  });

  // (b) defense in depth: the path guard alone blocks a handler that does no validation of its own.
  it('every variant: the /api/v1 path guard refuses it before a non-validating handler runs', async () => {
    const a = new Hono();
    a.use('*', paid.paidSurfaceGuard());
    a.get('/api/v1/token/:param/events', (c) => c.json({ data: 'leak' }));
    a.get('/api/v1/token/:param', (c) => c.json({ data: 'leak' }));
    a.get('/api/v1/snapshot/:param', (c) => c.json({ data: 'leak' }));
    const wrong: string[] = [];
    for (const path of VARIANTS) {
      const res = await a.fetch(new Request(`https://x${path}`));
      if (res.status !== 400 || (await res.text()).includes('leak')) wrong.push(`${res.status} ${path}`);
    }
    expect(wrong).toEqual([]);
    // Canonical paths pass the guard untouched.
    expect((await a.fetch(new Request('https://x/api/v1/token/ADBE/events'))).status).toBe(200);
    expect((await a.fetch(new Request(`https://x/api/v1/snapshot/${ADBE_ADDRESS}?block=1`))).status).toBe(200);
  });

  // The x402 library's path matcher runs a backtracking regex on the path; within the guard's set
  // that is quadratic in the length, so the guard bounds the length before the gate runs.
  it('an /api/v1 path over 128 characters is refused before the gate; one of 128 still reaches it', async () => {
    const before = facilitatorCalls.length;
    const long = await app.fetch(new Request(`https://x/api/v1/token/${'A'.repeat(5000)}`), env);
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: string }).error).toBe('Invalid request path.');
    expect(facilitatorCalls.length).toBe(before);
    const edge = `/api/v1/token/${'A'.repeat(128 - '/api/v1/token/'.length)}`;
    expect(edge.length).toBe(128);
    expect((await app.fetch(new Request(`https://x${edge}`), env)).status).toBe(402);
  });

  it('the path guard lets canonical paid paths through to the gate (still 402 unpaid, never 304)', async () => {
    for (const path of PAID) {
      const res = await app.fetch(new Request(`https://x${path}`), env);
      expect(res.status).toBe(402);
    }
    const first = await handlersApp.fetch(new Request('https://x/api/v1/token/ADBE'), env);
    expect(first.status).toBe(200);
  });

  // The gate's invariant: within [A-Za-z0-9._/:{}-] (the guard's set, over Hono's decoded path: no
  // `%` left, no line terminator) isPaidPath matches exactly what Hono (case-sensitive, strict
  // trailing slash, `:param` = one non-empty segment) routes to a paid handler: every routed path is
  // gated, and every gated path is routed. Checked over path shapes in that set.
  it('within the guard\'s character set, the gate matches exactly the paths a paid handler serves (both directions)', async () => {
    const bases = ['/api/v1/token/P', '/api/v1/token/P/events', '/api/v1/incidents', '/api/v1/snapshot/P'];
    // ':param' and '{param}' are route templates (x402 Bazaar's and OpenAPI's), probed literally.
    const params = ['ADBE', 'adbe', ADBE_ADDRESS, 'BRK.B', 'A-B', 'A_B', '.ADBE', 'ADBE.', '..A', '-', '_', '.x', ':param', ':', 'a:b', '{param}', '{', '}', 'a{b}'];
    const shapes: string[] = [];
    for (const base of bases) {
      for (const param of params) {
        const path = base.replace('P', param);
        const segs = path.split('/');
        shapes.push(path, `${path}/`, path.toUpperCase(), path.replace('/api/', '/API/'), path.replace('/v1/', '/V1/'));
        for (let i = 1; i < segs.length; i++) shapes.push([...segs.slice(0, i), '', ...segs.slice(i)].join('/'));
      }
    }
    const ungated: string[] = [];
    const overGated: string[] = [];
    const leaked: string[] = [];
    let routedCount = 0;
    for (const path of shapes) {
      expect(path).toMatch(/^[A-Za-z0-9._/:{}-]*$/);
      const bare = await handlersApp.fetch(new Request(`https://x${path}?block=1`), env);
      const routed = !(bare.status === 404 && (await bare.text()) === '404 Not Found');
      // As the gate sees it: c.req.path, which Hono decodes (`{` travels as %7B).
      const gated = isPaidPath(decodeURI(new URL(`https://x${path}`).pathname));
      if (routed) routedCount++;
      // Anything Hono routes to a paid handler is gated...
      if (routed && !gated) ungated.push(path);
      // ...and anything gated is routed to a paid handler (no 402 for a path Hono would 404).
      if (gated && !routed) overGated.push(path);
      const live = await app.fetch(new Request(`https://x${path}?block=1`), env);
      if (live.status === 200 || /"data"/.test(await live.text())) leaked.push(`${live.status} ${path}`);
    }
    expect(ungated).toEqual([]);
    expect(overGated).toEqual([]);
    expect(leaked).toEqual([]);
    // Both sides are populated: the shapes include routed paths and refused ones.
    expect(routedCount).toBeGreaterThan(40);
    expect(shapes.length - routedCount).toBeGreaterThan(200);
  });

  it.each([
    '/API/V1/TOKEN/ADBE',
    '/API/v1/token/ADBE',
    '/api/V1/incidents',
    '/api/v1/Incidents',
    '/api/v1/token/ADBE/',
    '/api/v1/incidents/',
    '/api/v1//token/ADBE',
    '/api/v1/token//ADBE',
    '/api/v1/token/ADBE//events',
    '/api/v1/snapshot/ADBE/',
  ])('%s: not a paid route for Hono, so not gated either: 404, no terms, no facilitator call', async (path) => {
    expect(isPaidPath(path)).toBe(false);
    // No limiter: outside the lowercase /api/v1/ prefix these count as free traffic, and this file's
    // other requests share the binding's 'unknown' client.
    __resetX402ForTest();
    const before = facilitatorCalls.length;
    const res = await app.fetch(new Request(`https://x${path}?block=1`), { ...env, PUBLIC_LIMITER: undefined });
    expect(res.status).toBe(404);
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(facilitatorCalls.length).toBe(before);
  });

  it('the matcher is skipped entirely for paths outside /api/v1/ (case-sensitive prefix)', () => {
    const paths = ['/', '/t/ADBE', '/docs', '/API/V1/TOKEN/ADBE', '/api/v2/token/ADBE', '/api/v1'];
    const test = vi.spyOn(RegExp.prototype, 'test');
    const exec = vi.spyOn(RegExp.prototype, 'exec');
    let results: boolean[];
    let regexCalls: number;
    try {
      results = paths.map((p) => isPaidPath(p));
      regexCalls = test.mock.calls.length + exec.mock.calls.length;
    } finally {
      test.mockRestore();
      exec.mockRestore();
    }
    expect(results).toEqual(paths.map(() => false));
    expect(regexCalls).toBe(0);
    // Control: a path under the prefix does run the patterns.
    const control = vi.spyOn(RegExp.prototype, 'test');
    let controlCalls: number;
    try {
      isPaidPath('/api/v1/nope');
      controlCalls = control.mock.calls.length;
    } finally {
      control.mockRestore();
    }
    expect(controlCalls).toBeGreaterThan(0);
  });

  it('a 400 from the guard is never a 304, even with a matching If-None-Match', async () => {
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE%0A', { headers: { 'If-None-Match': '*' } }), env);
    expect(res.status).toBe(400);
  });
});
