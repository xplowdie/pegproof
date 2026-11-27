import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import app from '../src/index.js';
import { readHealth } from '../src/reads.js';

// budget.test.ts covers /health's budget and kill switch; this file covers the collection-state rule
// and cursor_age_blocks, each with `now` pinned.
describe('readHealth — collection state rule', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('paused: no snapshot has ever been taken (cursor_age_blocks is a separate axis — null here because no tick ever resolved an anchor either)', async () => {
    await env.DB.prepare(
      "INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 100, '0xaa', '2026-09-16T12:00:00.000Z')"
    ).run();
    const h = await readHealth(env.DB, new Date('2026-09-16T13:00:00.000Z'));
    expect(h.collection).toBe('paused');
    expect(h.cursor_age_blocks).toBeNull();
    expect(h.open_gaps).toBe(0);
  });

  it('degraded: newest snapshot is older than 2h, zero gaps', async () => {
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000500, '0xaa', '2026-09-16T14:30:00.000Z')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, '2026-09-16T12:00:00.000Z', 64000000, '0xaa', '100', 1)"
    ).run();
    await env.DB.prepare(
      "INSERT INTO ticks (ts, anchor_block, ok, note) VALUES ('2026-09-16T14:30:00.000Z', 64000600, 1, '')"
    ).run();
    // exactly 2h30 after the snapshot: past the ">2h" threshold
    const h = await readHealth(env.DB, new Date('2026-09-16T14:30:00.000Z'));
    expect(h.collection).toBe('degraded');
    expect(h.cursor_age_blocks).toBe(100); // last_anchor_block(64000600) - cursor.last_block(64000500)
    expect(h.open_gaps).toBe(0);
  });

  it('degraded: fresh snapshot but an unresolved gap exists', async () => {
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000000, '0xaa', '2026-09-16T12:05:00.000Z')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, '2026-09-16T12:00:00.000Z', 64000000, '0xaa', '100', 1)"
    ).run();
    await env.DB.prepare(
      "INSERT INTO gaps (from_block, to_block, reason, resolved) VALUES (63999000, 63999500, 'rpc stall', 0)"
    ).run();
    const h = await readHealth(env.DB, new Date('2026-09-16T12:05:00.000Z'));
    expect(h.collection).toBe('degraded');
    expect(h.open_gaps).toBe(1);
  });

  it('live: an unresolved gap that ended before the 7-day coverage window does not degrade or count', async () => {
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 70000000, '0xaa', '2026-09-16T12:05:00.000Z')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, '2026-09-16T12:00:00.000Z', 70000000, '0xaa', '100', 1)"
    ).run();
    // to_block = cursor - WINDOW_7D_BLOCKS - 1: just outside; the second row ends exactly on the window edge
    await env.DB.prepare("INSERT INTO gaps (from_block, to_block, reason, resolved) VALUES (1000, 64014999, 'old', 0)").run();
    let h = await readHealth(env.DB, new Date('2026-09-16T12:05:00.000Z'));
    expect(h.collection).toBe('live');
    expect(h.open_gaps).toBe(0);
    await env.DB.prepare("INSERT INTO gaps (from_block, to_block, reason, resolved) VALUES (1000, 64015000, 'edge', 0)").run();
    h = await readHealth(env.DB, new Date('2026-09-16T12:05:00.000Z'));
    expect(h.collection).toBe('degraded');
    expect(h.open_gaps).toBe(1);
  });

  it('live: fresh snapshot, zero gaps; a resolved gap does not count', async () => {
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000100, '0xaa', '2026-09-16T12:05:00.000Z')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, '2026-09-16T12:00:00.000Z', 64000000, '0xaa', '100', 1)"
    ).run();
    await env.DB.prepare(
      "INSERT INTO gaps (from_block, to_block, reason, resolved) VALUES (63999000, 63999500, 'rpc stall', 1)"
    ).run();
    await env.DB.prepare(
      "INSERT INTO ticks (ts, anchor_block, ok, note) VALUES ('2026-09-16T12:05:00.000Z', 64000200, 1, '')"
    ).run();
    const h = await readHealth(env.DB, new Date('2026-09-16T12:05:00.000Z'));
    expect(h.collection).toBe('live');
    expect(h.cursor_age_blocks).toBe(100); // last_anchor_block(64000200) - cursor.last_block(64000100)
    expect(h.open_gaps).toBe(0);
  });

  it('cursor_age_blocks is null when there is no cursor row yet, even with a resolved anchor and a live snapshot', async () => {
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, '2026-09-16T12:00:00.000Z', 64000000, '0xaa', '100', 1)"
    ).run();
    await env.DB.prepare(
      "INSERT INTO ticks (ts, anchor_block, ok, note) VALUES ('2026-09-16T12:00:00.000Z', 64000000, 1, '')"
    ).run();
    const h = await readHealth(env.DB, new Date('2026-09-16T12:05:00.000Z'));
    expect(h.collection).toBe('live');
    expect(h.cursor_age_blocks).toBeNull();
  });

  it('cursor_age_blocks: cursor behind the newest anchor equals the difference (MAX() over the tail picks the newest, not the largest-by-insert-order-alone value)', async () => {
    await env.DB.prepare(
      "INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000500, '0xaa', '2026-09-16T12:05:00.000Z')"
    ).run();
    // an older tick with an earlier anchor, then the newest tick with the true "last anchor"
    await env.DB.prepare(
      "INSERT INTO ticks (ts, anchor_block, ok, note) VALUES ('2026-09-16T12:00:00.000Z', 64000400, 1, '')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO ticks (ts, anchor_block, ok, note) VALUES ('2026-09-16T12:05:00.000Z', 64000700, 1, '')"
    ).run();
    const h = await readHealth(env.DB, new Date('2026-09-16T12:05:00.000Z'));
    expect(h.cursor_age_blocks).toBe(200); // 64000700 - 64000500
  });

  it('cursor_age_blocks is null (never a fabricated 0) when every recent tick failed to resolve an anchor', async () => {
    await env.DB.prepare(
      "INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000500, '0xaa', '2026-09-16T12:05:00.000Z')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO ticks (ts, anchor_block, ok, note) VALUES ('2026-09-16T12:00:00.000Z', NULL, 0, 'anchor resolution failed')"
    ).run();
    await env.DB.prepare(
      "INSERT INTO ticks (ts, anchor_block, ok, note) VALUES ('2026-09-16T12:05:00.000Z', NULL, 0, 'anchor resolution failed')"
    ).run();
    const h = await readHealth(env.DB, new Date('2026-09-16T12:05:00.000Z'));
    expect(h.cursor_age_blocks).toBeNull();
  });

  it('budget — healthy path: 100 ticks, every one with a resolved anchor (the observed production profile — 0 nulls across the last 100 ticks), stays well under the 50-row cap', async () => {
    await env.DB.prepare(
      "INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000098, '0xaa', '2026-09-16T12:00:00.000Z')"
    ).run();
    // One multi-VALUES statement (a loop was too slow); values inlined because D1 caps bound
    // parameters per statement.
    const values = Array.from({ length: 100 }, (_, i) => `('2026-09-16T12:00:00.000Z', ${64000000 + i}, 1, '')`).join(', ');
    await env.DB.prepare(`INSERT INTO ticks (ts, anchor_block, ok, note) VALUES ${values}`).run();
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/health'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.collection).toBe('paused'); // no snapshot seeded — this test is about the ticks tail's read cost, not collection
    expect(body.cursor_age_blocks).toBe(1); // last_anchor_block (64000099, the newest row) - cursor_block (64000098)
    expect(counts.statements).toBeLessThanOrEqual(1);
    // The anchor read matches on the newest row: 5 rows in all.
    expect(counts.rowsRead).toBe(5);
  });

  it('budget — worst case: a full 100-tick anchor-resolution outage (every recent tick failed to resolve one) costs more than the route\'s normal cap', async () => {
    await env.DB.prepare(
      "INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64100000, '0xaa', '2026-09-16T12:00:00.000Z')"
    ).run();
    // Single multi-VALUES statement (see the healthy-path test above for why).
    const values = Array.from({ length: 100 }, () => "('2026-09-16T12:00:00.000Z', NULL, 0, 'anchor resolution failed')").join(', ');
    await env.DB.prepare(`INSERT INTO ticks (ts, anchor_block, ok, note) VALUES ${values}`).run();
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/health'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.collection).toBe('paused');
    expect(body.cursor_age_blocks).toBeNull(); // no resolved anchor anywhere in the bounded window — never a fabricated 0
    expect(counts.statements).toBeLessThanOrEqual(1);
    // A full anchor outage: the one case over the ≤50-row budget, asserted exactly.
    expect(counts.rowsRead).toBe(104);
  });
});
