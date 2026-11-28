import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { paidRoutesApp as handlersApp, __resetLedgerCacheForTest } from '../src/paid-routes.js';
import app from '../src/index.js';

const env = { ...rawEnv };

const OPERATIONAL_ROWS = 600;

// Two integrity rows are the OLDEST (lowest ids), buried under a pile of newer operational
// noise — the production shape (2 r0a_divergence under 8,639 collector_error). A third integrity
// row (rebaseline) sits in between so the default scope has three kinds to return.
async function seedIncidents(db: D1Database): Promise<void> {
  const ins = (type: string, i: number) =>
    db
      .prepare('INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (NULL, ?, ?, ?, 0)')
      .bind(`2026-09-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`, type, `d${i}`);
  const stmts = [ins('r0a_divergence', 0), ins('r0b_divergence', 1), ins('rebaseline', 2)];
  for (let i = 0; i < OPERATIONAL_ROWS; i++) stmts.push(ins('collector_error', 10 + i));
  await db.batch(stmts);
}

async function get(path: string, db: D1Database = env.DB) {
  const res = await handlersApp.fetch(new Request(`https://x${path}`), { ...env, DB: db });
  return { res, body: (await res.json()) as any };
}

const types = (b: any): string[] => b.data.incidents.map((r: any) => r.type);

describe('GET /api/v1/incidents type scope', () => {
  beforeEach(() => __resetGuardianForTest());
  afterEach(() => __resetGuardianForTest());
  beforeEach(async () => {
    await applySchema(env.DB);
    await seedIncidents(env.DB);
  });

  it('defaults to integrity incidents only, newest first, despite operational rows being newer', async () => {
    const { res, body } = await get('/api/v1/incidents?limit=100');
    expect(res.status).toBe(200);
    expect(types(body)).toEqual(['rebaseline', 'r0b_divergence', 'r0a_divergence']);
  });

  it('?type=integrity is identical to the default', async () => {
    const a = await get('/api/v1/incidents?limit=100');
    const b = await get('/api/v1/incidents?limit=100&type=integrity');
    expect(types(b.body)).toEqual(types(a.body));
  });

  it('?type=operational returns only collector_error', async () => {
    const { body } = await get('/api/v1/incidents?limit=100&type=operational');
    expect(body.data.incidents.length).toBe(100);
    expect(new Set(types(body))).toEqual(new Set(['collector_error']));
  });

  it('?type=all returns both kinds, newest id first', async () => {
    // Trim the noise so a single page spans both categories.
    await env.DB.prepare("DELETE FROM integrity_incidents WHERE type = 'collector_error' AND id > 5").run();
    const { body } = await get('/api/v1/incidents?limit=100&type=all');
    expect(types(body)).toEqual(['collector_error', 'collector_error', 'rebaseline', 'r0b_divergence', 'r0a_divergence']);
  });

  it.each(['bogus', 'INTEGRITY', '', 'integrity,all', 'constructor'])('an invalid ?type=%j is a 400, not the default', async (t) => {
    const { res, body } = await get(`/api/v1/incidents?type=${encodeURIComponent(t)}`);
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/Invalid type/);
    expect(body.data).toBeUndefined();
  });

  it('limit is still clamped (never rejected) alongside type', async () => {
    const hi = await get('/api/v1/incidents?type=operational&limit=100000');
    expect(hi.res.status).toBe(200);
    expect(hi.body.data.incidents.length).toBe(100);
    const lo = await get('/api/v1/incidents?type=operational&limit=0');
    expect(lo.res.status).toBe(200);
    expect(lo.body.data.incidents.length).toBe(1);
    const two = await get('/api/v1/incidents?type=integrity&limit=2');
    expect(types(two.body)).toEqual(['rebaseline', 'r0b_divergence']);
  });

  it('integrity query does not scan the operational rows (idx_incidents_type_id)', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const { res } = await get('/api/v1/incidents?limit=100', proxy);
    expect(res.status).toBe(200);
    console.log(`incidents integrity feed rows_read: ${counts.rowsRead} (operational rows=${OPERATIONAL_ROWS})`);
    expect(counts.rowsRead).toBeLessThan(40);
  });

  // The plan is pinned with INDEXED BY, so a missing index must fail LOUDLY rather than degrade
  // into a silent full scan of a table that only ever grows. This is the property that matters:
  // a deploy that ran ahead of its index migration is visible on the first request.
  it('a missing index is a loud failure, not a silent full scan', async () => {
    await env.DB.prepare('DROP INDEX idx_incidents_type_id').run();
    // Raw fetch, not get(): an unhandled D1 error is a plain-text 500, not JSON.
    const res = await handlersApp.fetch(new Request('https://x/api/v1/incidents'), env);
    expect(res.status).toBeGreaterThanOrEqual(500);
    // The generic body never echoes the D1 error text (which names the schema).
    expect(await res.text()).not.toMatch(/idx_incidents_type_id|SQLITE/);
  });

  // `all` has no WHERE clause, so the newest-first primary-key walk stops after `limit` rows; an
  // all-types IN-list would have sorted the whole table to find the newest few.
  it('type=all reads about `limit` rows, not the whole table', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const { res, body } = await get('/api/v1/incidents?type=all&limit=5', proxy);
    expect(res.status).toBe(200);
    expect(body.data.incidents.length).toBe(5);
    console.log(`incidents all feed rows_read at limit=5: ${counts.rowsRead} (table rows=${OPERATIONAL_ROWS + 3})`);
    expect(counts.rowsRead).toBeLessThan(40);
  });
});

// The feed is about every token, so its envelope says what the manifest's does (/v1/series): the
// WEAKEST token's ledger watermark and coverage, and no state_as_of (that dates one token's balance).
// The "nothing known about a token" defaults, 0 and gap, would make an assistant call the feed
// "possibly incomplete".
describe('GET /api/v1/incidents envelope', () => {
  const freeEnv = { ...rawEnv, PAYMENTS: '0', PUBLIC_LIMITER: undefined } as typeof rawEnv;

  async function seedSummary(db: D1Database, id: number, ledger: number, h24: string, d7: string): Promise<void> {
    const address = '0x' + String(id).padStart(40, '0');
    await db
      .prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, 18, 'treasury', '[]')")
      .bind(id, address, `T${id}`)
      .run();
    await db
      .prepare(
        `INSERT INTO public_token_summary
           (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, treasury_balance,
            ui_multiplier, ledger_as_of_block, ledger_coverage_24h, ledger_coverage_7d, events_24h, events_7d,
            flags, updated_at)
         VALUES (?, ?, ?, 64000000, '2026-09-20T00:00:00.000Z', '1000', '0', '1000000000000000000',
                 ?, ?, ?, 3, 10, '[]', '2026-09-20T00:00:00.000Z')`
      )
      .bind(id, `T${id}`, address, ledger, h24, d7)
      .run();
  }

  beforeEach(() => (__resetGuardianForTest(), __resetLedgerCacheForTest()));
  afterEach(() => __resetGuardianForTest());
  beforeEach(async () => {
    await applySchema(env.DB);
    await seedIncidents(env.DB);
  });

  // One read of every token's summary per call would reach the rows-read guardian at about 140 calls a
  // minute, under the MCP limit of 600: the figures change every 10 minutes, so a minute's cache is exact enough.
  it('reads the weakest-token figures at most once a minute per isolate', async () => {
    for (let i = 1; i <= 5; i++) await seedSummary(env.DB, i, 64000000, 'complete', 'complete');
    const first = budgetDb(env.DB);
    await get('/api/v1/incidents?limit=100', first.proxy);
    expect(first.counts.statements).toBe(2);
    const second = budgetDb(env.DB);
    const { body } = await get('/api/v1/incidents?limit=100', second.proxy);
    expect(second.counts.statements).toBe(1);
    expect(body.ledger_coverage).toEqual({ h24: 'complete', d7: 'complete' });
  });

  it('describes the weakest token: lowest ledger watermark, worst coverage per window, no state_as_of', async () => {
    await seedSummary(env.DB, 1, 64000000, 'complete', 'complete');
    await seedSummary(env.DB, 2, 63990000, 'partial', 'complete');
    await seedSummary(env.DB, 3, 64010000, 'complete', 'gap');
    const { body } = await get('/api/v1/incidents');
    expect(body.ledger_as_of_block).toBe(63990000);
    expect(body.ledger_coverage).toEqual({ h24: 'partial', d7: 'gap' });
    expect(body.state_as_of_block).toBeNull();
    expect(body.state_as_of_time).toBeNull();
  });

  it('every token complete reads complete, through the MCP tool too', async () => {
    await seedSummary(env.DB, 1, 64000000, 'complete', 'complete');
    await seedSummary(env.DB, 2, 63990000, 'complete', 'complete');
    const { body } = await get('/api/v1/incidents');
    expect(body.ledger_as_of_block).toBe(63990000);
    expect(body.ledger_coverage).toEqual({ h24: 'complete', d7: 'complete' });
    const res = await app.fetch(
      new Request('https://x/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_incidents', arguments: { type: 'integrity' } } }),
      }),
      freeEnv
    );
    const out = ((await res.json()) as any).result.structuredContent;
    expect(out.ledger_as_of_block).toBe(63990000);
    expect(out.ledger_coverage).toEqual({ h24: 'complete', d7: 'complete' });
  });

  it('with no token summarised yet, keeps the nothing-known default (0, gap)', async () => {
    const { body } = await get('/api/v1/incidents');
    expect(body.ledger_as_of_block).toBe(0);
    expect(body.ledger_coverage).toEqual({ h24: 'gap', d7: 'gap' });
  });

  it('/docs says so, in the words it uses for the /v1/series manifest', async () => {
    const html = await (await app.fetch(new Request('https://x/docs'), freeEnv)).text();
    const row = html.slice(html.indexOf('<tr><td><code>GET /api/v1/incidents'), html.indexOf('</tr>', html.indexOf('<tr><td><code>GET /api/v1/incidents')));
    expect(row).toContain('In the envelope, <code>ledger_as_of_block</code> and <code>ledger_coverage</code> describe the weakest token; <code>state_as_of_*</code> are <code>null</code>.');
  });

  it('costs one more statement, reading one summary row per token', async () => {
    for (let i = 1; i <= 5; i++) await seedSummary(env.DB, i, 64000000, 'complete', 'complete');
    const { proxy, counts } = budgetDb(env.DB);
    const { res } = await get('/api/v1/incidents?limit=100', proxy);
    expect(res.status).toBe(200);
    console.log(`incidents feed with 5 summaries: ${counts.statements} statements, rows_read ${counts.rowsRead}`);
    expect(counts.statements).toBe(2);
    expect(counts.rowsRead).toBeLessThan(40 + 5);
  });
});
