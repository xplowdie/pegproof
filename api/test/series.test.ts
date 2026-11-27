import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import app from '../src/index.js';
import { seriesRoute } from '../src/series.js';

// Same secret-free placeholder paid-routes.test.ts uses, so a request that WOULD hit the payment
// gate gets a real 402 rather than a crash — which is what makes the "free" assertions meaningful.
const env = { ...rawEnv, PAY_TO_ADDRESS: '0x000000000000000000000000000000000000dead' };

// Real REGISTRY entries (registry.gen.ts): resolveToken resolves to these addresses regardless of
// what D1 holds, so the D1 fixture must reuse them.
const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const NVDA_IMPOSTOR = '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3';

async function seedToken(db: D1Database, id: number, ticker: string, address: string, flags = '[]'): Promise<void> {
  await db
    .prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, 18, 'treasury', '[]')"
    )
    .bind(id, address, ticker)
    .run();
  await db
    .prepare(
      `INSERT INTO public_token_summary
         (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, treasury_balance,
          ui_multiplier, ledger_as_of_block, ledger_coverage_24h, ledger_coverage_7d, events_24h, events_7d,
          flags, updated_at)
       VALUES (?, ?, ?, 64000000, '2026-09-20T00:00:00.000Z', '1000', '500', '1000000000000000000',
               64000000, 'complete', 'partial', 3, 10, ?, '2026-09-20T00:00:00.000Z')`
    )
    .bind(id, ticker, address, flags)
    .run();
}

async function seedSnapshots(db: D1Database, tokenId: number, n: number, finalizedUpTo = n): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < n; i++) {
    const day = new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString();
    stmts.push(
      db
        .prepare(
          `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, treasury_balance, ui_multiplier, finalized)
           VALUES (?, ?, ?, '0xh', ?, '5', '1000000000000000000', ?)`
        )
        .bind(tokenId, day, 1000 + i, String(100 + i), i < finalizedUpTo ? 1 : 0)
    );
  }
  await db.batch(stmts);
}

const get = (path: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`https://x${path}`, { headers }), env);

describe('free citable series routes', () => {
  beforeEach(() => __resetGuardianForTest());
  afterEach(() => __resetGuardianForTest());
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  // The series routes are free: a 402 here would mean the payment gate caught them.
  it.each(['/v1/series', '/v1/series/ADBE'])('%s is FREE: no payment header answers 200, never 402', async (path) => {
    await seedToken(env.DB, 1, 'ADBE', ADBE);
    await seedSnapshots(env.DB, 1, 2);
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.status).not.toBe(402);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  describe('GET /v1/series (manifest)', () => {
    it('lists one entry per token with coverage and parsed flags', async () => {
      await seedToken(env.DB, 1, 'ADBE', ADBE, '["gap_24h"]');
      await seedToken(env.DB, 2, 'NVDA', NVDA);
      const b = await (await get('/v1/series')).json<any>();
      expect(b.data.map((t: any) => t.ticker)).toEqual(['ADBE', 'NVDA']);
      const adbe = b.data[0];
      expect(adbe).toEqual({
        ticker: 'ADBE',
        address: ADBE,
        state_as_of_block: 64000000,
        state_as_of_time: '2026-09-20T00:00:00.000Z',
        ledger_coverage: { h24: 'complete', d7: 'partial' },
        events_24h: 3,
        events_7d: 10,
        flags: ['gap_24h'],
        history: null,
      });
      expect(b.data[1].flags).toEqual([]);
      // envelope describes the weakest token
      expect(b.ledger_coverage).toEqual({ h24: 'complete', d7: 'partial' });
    });

    it('is O(tokens): 1 statement, about two rows read per token, never touching balance_snapshots', async () => {
      await seedToken(env.DB, 1, 'ADBE', ADBE);
      await seedToken(env.DB, 2, 'NVDA', NVDA);
      await seedSnapshots(env.DB, 1, 50); // must not be read
      const { proxy, counts } = budgetDb(env.DB);
      const res = await app.fetch(new Request('https://x/v1/series'), { ...env, DB: proxy });
      expect(res.status).toBe(200);
      expect(counts.statements).toBe(1);
      expect(counts.rowsRead).toBeLessThanOrEqual(4);
    });

    it('an empty summary table answers 200 with an empty list', async () => {
      const b = await (await get('/v1/series')).json<any>();
      expect(b.data).toEqual([]);
      expect(b.ledger_as_of_block).toBe(0);
    });
  });

  describe('GET /v1/series/:param', () => {
    it('returns points newest-first and surfaces finalized per point (never filtered)', async () => {
      await seedToken(env.DB, 1, 'ADBE', ADBE);
      await seedSnapshots(env.DB, 1, 5, 3); // oldest 3 finalized, newest 2 not
      const b = await (await get('/v1/series/ADBE')).json<any>();
      const pts = b.data.points;
      expect(pts.length).toBe(5);
      expect(pts.map((p: any) => p.block)).toEqual([1004, 1003, 1002, 1001, 1000]);
      expect(pts.map((p: any) => p.finalized)).toEqual([false, false, true, true, true]);
      expect(Object.keys(pts[0]).sort()).toEqual(
        ['block', 'finalized', 'treasury_balance', 'ts', 'total_supply', 'ui_multiplier'].sort()
      );
      expect(pts[0].total_supply).toBe('104');
      expect(b.data.ticker).toBe('ADBE');
      expect(b.state_as_of_block).toBe(64000000);
    });

    it('resolves by ticker (any case) AND by contract address, to the same series', async () => {
      await seedToken(env.DB, 1, 'ADBE', ADBE);
      await seedSnapshots(env.DB, 1, 3);
      const byTicker = await (await get('/v1/series/adbe')).json<any>();
      const byAddr = await (await get(`/v1/series/${ADBE}`)).json<any>();
      expect(byTicker.data.points).toEqual(byAddr.data.points);
      expect(byAddr.data.address).toBe(ADBE);
    });

    it('an unknown ticker or address is a 404 in the established {error} shape', async () => {
      const t = await get('/v1/series/ZZZZ');
      expect(t.status).toBe(404);
      expect((await t.json<any>()).error).toMatch(/ZZZZ/);
      const a = await get('/v1/series/0x1234567890abcdef1234567890abcdef12345678');
      expect(a.status).toBe(404);
      expect(typeof (await a.json<any>()).error).toBe('string');
    });

    it('a known impostor address is a 404 (no history tracked), never a series', async () => {
      const res = await get(`/v1/series/${NVDA_IMPOSTOR}`);
      expect(res.status).toBe(404);
      expect((await res.json<any>()).error).toBeTruthy();
    });

    it('a real but not-yet-materialized token answers 200 with an empty series, not a 404', async () => {
      const b = await (await get('/v1/series/ADBE')).json<any>();
      expect(b.data.points).toEqual([]);
      expect(b.citation.schema_version).toBe('1');
    });

    it('an ambiguous ticker answers 200 with candidates, never a guess', async () => {
      const fixture = [
        { ticker: 'DUP', name: 'First', address: '0x01', decimals: 18 },
        { ticker: 'DUP', name: 'Second', address: '0x02', decimals: 18 },
      ];
      const res = await seriesRoute(env, 'DUP', new URL('https://x/v1/series/DUP'), fixture);
      expect(res.status).toBe(200);
      expect((await res.json<any>()).data.candidates.length).toBe(2);
    });

    describe('limit', () => {
      beforeEach(async () => {
        await seedToken(env.DB, 1, 'ADBE', ADBE);
        await seedSnapshots(env.DB, 1, 450);
      });
      const count = async (qs: string) => (await (await get(`/v1/series/ADBE${qs}`)).json<any>()).data.points.length;

      it('defaults to 400 and never exceeds the hard max of 400', async () => {
        expect(await count('')).toBe(400);
        expect(await count('?limit=400')).toBe(400);
        expect(await count('?limit=5000')).toBe(400);
      });
      it('honours a smaller limit', async () => {
        expect(await count('?limit=7')).toBe(7);
      });
      it('clamps zero, negative and non-numeric to 1, like the paid routes — never an error', async () => {
        expect(await count('?limit=0')).toBe(1);
        expect(await count('?limit=-5')).toBe(1);
        expect(await count('?limit=abc')).toBe(1);
      });

      // The trap: the Cache API key strips the query string for every other free route. Prime the
      // cache with limit=10, then ask for limit=400 — a collision would serve the 10-point body.
      it('?limit=10 and ?limit=400 never serve each other\'s body from cache', async () => {
        expect(await count('?limit=10')).toBe(10);
        expect(await count('?limit=400')).toBe(400);
        expect(await count('?limit=10')).toBe(10); // and the first is still its own entry
        expect(await count('')).toBe(400); // default shares the max's entry, correctly
        expect(await count('?limit=999999&junk=1')).toBe(400);
      });

      it('worst case (limit=400): 2 statements, rows_read within ~2x the cap plus a handful', async () => {
        const { proxy, counts } = budgetDb(env.DB);
        const res = await app.fetch(new Request('https://x/v1/series/ADBE?limit=400'), { ...env, DB: proxy });
        expect(res.status).toBe(200);
        expect(counts.statements).toBe(2);
        expect(counts.rowsRead).toBeLessThanOrEqual(2 * 400 + 10);
        // Hard cap: well under a table scan (450 rows seeded for this token).
        expect(counts.rowsRead).toBeGreaterThanOrEqual(400);
      });
    });
  });

  describe('citation block', () => {
    it.each(['/v1/series', '/v1/series/ADBE?limit=5'])('%s carries a well-formed citation with a query-free canonical_url', async (path) => {
      await seedToken(env.DB, 1, 'ADBE', ADBE);
      await seedSnapshots(env.DB, 1, 3);
      const b = await (await get(path)).json<any>();
      const c = b.citation;
      expect(c.schema_version).toBe('1');
      expect(c.license).toBe('CC-BY-4.0');
      expect(c.publisher).toBe('pegproof');
      expect(c.canonical_url).toBe(`https://x${path.split('?')[0]}`);
      expect(c.canonical_url).not.toContain('?');
      expect(c.methodology_url).toBe('https://x/methodology');
      expect(c.source).toMatch(/Robinhood Chain \(chain ID 4663\)/);
      expect(c.source).not.toMatch(/\bBase\b/); // Base is the x402 payment network, not where the tokens live
      const today = new Date().toISOString().slice(0, 10);
      expect(c.cite_as).toContain('pegproof');
      expect(c.cite_as).toContain(today);
      expect(c.cite_as).toContain(c.canonical_url);
      expect(c.cite_as).not.toContain('Daily'); // the route returns every snapshot, not one per day
      // base envelope fields are all still there
      for (const k of ['data', 'state_as_of_block', 'state_as_of_time', 'ledger_as_of_block', 'ledger_coverage', 'market_state', 'flags']) {
        expect(b).toHaveProperty(k);
      }
    });
  });

  describe('paid routes are unchanged', () => {
    it('no paid route carries a citation key, and the series routes never reach the payment gate', async () => {
      await seedToken(env.DB, 1, 'ADBE', ADBE);
      const { paidRoutesApp } = await import('../src/paid-routes.js');
      for (const path of ['/api/v1/token/ADBE', '/api/v1/token/ADBE/events', '/api/v1/incidents', '/api/v1/snapshot/ADBE?block=64000000']) {
        const res = await paidRoutesApp.fetch(new Request(`https://x${path}`), env);
        expect(res.status).toBe(200);
        const b = await res.json<any>();
        expect(b).not.toHaveProperty('citation');
        expect(Object.keys(b).sort()).toEqual(
          ['data', 'flags', 'ledger_as_of_block', 'ledger_coverage', 'market_state', 'state_as_of_block', 'state_as_of_time'].sort()
        );
        // and through the real app they still demand payment
        expect((await get(path)).status).toBe(402);
      }
    });
  });
});
describe('the free JSON routes carry the full-history proof, additively', () => {
  beforeEach(() => __resetGuardianForTest());
  afterEach(() => __resetGuardianForTest());
  beforeEach(async () => {
    await applySchema(env.DB);
    await seedToken(env.DB, 1, 'ADBE', ADBE);
    await seedToken(env.DB, 2, 'NVDA', NVDA);
    await env.DB.prepare(
      "INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES (1, 64000000, '1000', '1000', '0', 'match', '2026-09-20T01:00:00.000Z')"
    ).run();
  });

  it('the manifest gives each token its proof state, null where no check ran, and keeps every existing field', async () => {
    const b = await (await get('/v1/series')).json<any>();
    const by = (t: string) => b.data.find((d: any) => d.ticker === t);
    expect(by('ADBE').history).toEqual({ status: 'match', diff: '0', checked_at: '2026-09-20T01:00:00.000Z' });
    expect(by('NVDA').history).toBeNull();
    expect(by('ADBE').events_7d).toBe(10);
    expect(by('ADBE').ledger_coverage).toEqual({ h24: 'complete', d7: 'partial' });
  });

  it("a token's series carries its proof state", async () => {
    const b = await (await get('/v1/series/ADBE')).json<any>();
    expect(b.data.history).toEqual({ status: 'match', diff: '0', checked_at: '2026-09-20T01:00:00.000Z' });
    expect(Array.isArray(b.data.points)).toBe(true);
    expect((await (await get('/v1/series/NVDA')).json<any>()).data.history).toBeNull();
  });
});
