import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { recordRowsRead, overBudget, GUARDIAN_ROWS_PER_MINUTE, __resetGuardianForTest } from '../src/guardian.js';
import { READ_HEALTH_ROWS_CAP } from '../src/reads.js';
import { budgetDb, applySchema } from './helpers/d1-budget.js';

describe('GET /health', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
    // Seeded relative to now: /health compares against the wall clock.
    const recentTs = new Date(Date.now() - 5 * 60_000).toISOString();
    await env.DB.prepare("INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000000, '0xaa', ?)").bind(recentTs).run();
    await env.DB.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')").run();
    await env.DB.prepare("INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, ?, 64000000, '0xaa', '100', 1)").bind(recentTs).run();
    // The tick's anchor makes cursor_age_blocks a number (0: the cursor caught up to the anchor).
    await env.DB.prepare("INSERT INTO ticks (ts, anchor_block, ok, note) VALUES (?, 64000000, 1, '')").bind(recentTs).run();
  });

  it('reports collection state and costs at most 1 statement / 50 rows', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/health'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.collection).toBe('live');
    expect(typeof body.cursor_age_blocks).toBe('number');
    expect(body.open_gaps).toBe(0);
    expect(counts.statements).toBeLessThanOrEqual(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(READ_HEALTH_ROWS_CAP);
  });

  it('never derives collection from ticks.ok', async () => {
    // A failed tick next to the fresh snapshot.
    await env.DB.prepare("INSERT INTO ticks (ts, ok, note) VALUES (?, 0, 'honest stall')").bind(new Date().toISOString()).run();
    const res = await app.fetch(new Request('https://x/health'), env);
    expect((await res.json<any>()).collection).toBe('live');
  });

  it('PUBLIC_ENABLED=0 serves 503 with Retry-After on every route', async () => {
    const res = await app.fetch(new Request('https://x/health'), { ...env, PUBLIC_ENABLED: '0' });
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
  });
});

describe('budgetDb — db.batch()', () => {
  // No route batches today; this keeps the harness counting correctly for the first one that does.
  beforeEach(async () => {
    await applySchema(env.DB);
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (2, '0xdef', 'GOOGL', 18, 'treasury', '[]')"
    ).run();
  });

  it('sums meta.rows_read across every statement in a batch, using this proxy\'s own wrapped statements', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const stmtA = proxy.prepare('SELECT * FROM tokens WHERE id = ?').bind(1);
    const stmtB = proxy.prepare('SELECT * FROM tokens WHERE id = ?').bind(2);
    const results: any[] = await (proxy as any).batch([stmtA, stmtB]);
    expect(results.length).toBe(2);
    expect(results[0].results[0].ticker).toBe('ADBE');
    expect(results[1].results[0].ticker).toBe('GOOGL');
    const expectedTotal = results.reduce((sum, r) => sum + (r?.meta?.rows_read ?? 0), 0);
    expect(expectedTotal).toBeGreaterThan(0);
    expect(counts.statements).toBe(2);
    expect(counts.rowsRead).toBe(expectedTotal);
  });
});

// The guardian's counters are module-level and tests share an isolate, so each test resets them.
describe('rows-read guardian', () => {
  beforeEach(() => __resetGuardianForTest());
  afterEach(() => __resetGuardianForTest());

  it('stays under budget below the ceiling and trips at it', () => {
    recordRowsRead(GUARDIAN_ROWS_PER_MINUTE - 1);
    expect(overBudget()).toBe(false);
    recordRowsRead(1);
    expect(overBudget()).toBe(true);
  });

  it('a tripped guardian serves 503 + Retry-After and reads no D1 rows', async () => {
    recordRowsRead(GUARDIAN_ROWS_PER_MINUTE + 1);
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/'), { ...env, DB: proxy });
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(counts.statements).toBe(0);
  });

  it('the window rolls: budget spent more than a minute ago no longer counts', () => {
    recordRowsRead(GUARDIAN_ROWS_PER_MINUTE + 1, Date.now() - 61_000);
    expect(overBudget(Date.now())).toBe(false);
  });
});

// Through app.fetch, so the cache composes with the ETag/CORS middleware as in production.
describe('Cache API on free routes', () => {
  beforeEach(() => __resetGuardianForTest());
  afterEach(() => __resetGuardianForTest());

  beforeEach(async () => {
    await applySchema(env.DB);
    const recentTs = new Date(Date.now() - 5 * 60_000).toISOString();
    await env.DB.prepare("INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000000, '0xaa', ?)").bind(recentTs).run();
    await env.DB.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')").run();
    await env.DB.prepare("INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, ?, 64000000, '0xaa', '100', 1)").bind(recentTs).run();
  });

  it('a second identical request is served from cache — zero D1 statements', async () => {
    const first = await app.fetch(new Request('https://x/health'), env);
    expect(first.status).toBe(200);
    const { proxy, counts } = budgetDb(env.DB);
    const second = await app.fetch(new Request('https://x/health'), { ...env, DB: proxy });
    expect(second.status).toBe(200);
    expect(counts.statements).toBe(0);
    expect(await second.text()).toBe(await first.clone().text());
  });

  it('a cached response still carries its ETag', async () => {
    const first = await app.fetch(new Request('https://x/health'), env);
    const etag = first.headers.get('ETag');
    expect(etag).toBeTruthy();
    const second = await app.fetch(new Request('https://x/health'), env);
    expect(second.headers.get('ETag')).toBe(etag);
  });

  it('a repeat request with a matching If-None-Match gets a 304 served from cache, not the cached body', async () => {
    const first = await app.fetch(new Request('https://x/health'), env);
    const etag = first.headers.get('ETag')!;
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/health', { headers: { 'If-None-Match': etag } }), { ...env, DB: proxy });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    expect(counts.statements).toBe(0); // served from cache, not a fresh D1 read + etag compare
  });

  it('a 503 (kill-switch or guardian) is never cached', async () => {
    recordRowsRead(GUARDIAN_ROWS_PER_MINUTE + 1);
    const tripped = await app.fetch(new Request('https://x/health'), env);
    expect(tripped.status).toBe(503);
    __resetGuardianForTest();
    const { proxy, counts } = budgetDb(env.DB);
    const after = await app.fetch(new Request('https://x/health'), { ...env, DB: proxy });
    expect(after.status).toBe(200);
    expect(counts.statements).toBeGreaterThan(0); // a fresh D1 read — the 503 above left nothing cached
  });

  it('over budget still serves a cache hit', async () => {
    await app.fetch(new Request('https://x/health'), env); // warm the cache
    recordRowsRead(GUARDIAN_ROWS_PER_MINUTE + 1);
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/health'), { ...env, DB: proxy });
    expect(res.status).toBe(200); // served from cache despite being over budget
    expect(counts.statements).toBe(0);
  });
});
