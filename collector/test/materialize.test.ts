import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, encodeFunctionData, parseAbi, padHex, toHex, numberToHex } from 'viem';
import { materializeTick, MATERIALIZER_CONSUMER, BUCKET_BLOCKS, MAX_DIRTY_ROWS_PER_PASS, PARTIAL_SLACK_BLOCKS } from '../src/materialize.js';
import { WINDOW_24H_BLOCKS } from '../src/ledger-windows.js';
import { runTickFast } from './runtick-helper.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import { TRANSFER_TOPIC } from '../src/ingest.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';

/**
 * `materializeTick` phase 1 (bucket recompute) and phase 2 (public_token_summary + public_site_snapshot).
 * Tables are freshly re-created per test (schema.sql split on bare `;`, as in ingest-dirty.test.ts's
 * resetDb). Phase 2 always runs and public_token_summary starts empty, so every phase-1 test also
 * exercises phase 2's bootstrap branch; the round-trip pin in the first test accounts for that.
 */

const TOKEN1_ADDR = '0xtoken0000000000000000000000000000000001';
const TOKEN2_ADDR = '0xtoken0000000000000000000000000000000002';
const TOKEN3_ADDR = '0xtoken0000000000000000000000000000000003';
const FROM_ADDR = '0xfrom00000000000000000000000000000000001';
const TO_ADDR = '0xto000000000000000000000000000000000001';

function hash(seed: string): string {
  return ('0x' + seed).padEnd(66, '0').slice(0, 66);
}

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) {
    await env.DB.exec(stmt);
  }
  for (const table of [
    'token_history_proof',
    'token_days',
    'public_token_series',
    'tokens',
    'events',
    'ingest_dirty',
    'dirty_watermarks',
    'events_buckets',
    'balance_snapshots',
    'integrity_incidents',
    'gaps',
    'public_token_summary',
    'public_site_snapshot',
    'public_site_daily',
    'history_backfill',
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

async function seedTestTokens() {
  await env.DB.prepare(
    `INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'TOK1', 18, 'treasury', '[]')`
  )
    .bind(TOKEN1_ADDR)
    .run();
  await env.DB.prepare(
    `INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (2, ?, 'TOK2', 18, 'treasury', '[]')`
  )
    .bind(TOKEN2_ADDR)
    .run();
}

async function seedMaterializerWatermark(lastId = 0) {
  await env.DB.prepare(`INSERT INTO dirty_watermarks (consumer, last_id) VALUES (?, ?)`).bind(MATERIALIZER_CONSUMER, lastId).run();
}

let txSeed = 0;
/** Seeds one `events` row — a fresh tx_hash every call (events' own UNIQUE(tx_hash, log_index)). */
async function seedEvent(tokenId: number, block: number, kind: string, value: bigint) {
  txSeed += 1;
  const tx = hash(`tx${txSeed}`);
  const blockHash = hash(`blk${block}`);
  await env.DB.prepare(
    `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`
  )
    .bind(tokenId, block, blockHash, tx, FROM_ADDR, TO_ADDR, value.toString(), kind)
    .run();
}

/** Seeds one `ingest_dirty` row (id autoincrements) and returns its id. */
async function seedDirty(tokenId: number, fromBlock: number, toBlock: number): Promise<number> {
  const result = await env.DB.prepare(`INSERT INTO ingest_dirty (token_id, from_block, to_block) VALUES (?, ?, ?)`)
    .bind(tokenId, fromBlock, toBlock)
    .run();
  return (result as any).meta.last_row_id as number;
}

async function bucketRow(tokenId: number, bucket: number): Promise<any> {
  return env.DB.prepare('SELECT * FROM events_buckets WHERE token_id = ? AND bucket = ?').bind(tokenId, bucket).first();
}

async function watermarkRow(): Promise<{ last_id: number } | null> {
  return (await env.DB.prepare('SELECT last_id FROM dirty_watermarks WHERE consumer = ?').bind(MATERIALIZER_CONSUMER).first()) as any;
}

async function seedSnapshot(
  tokenId: number,
  opts: { block: number; ts: string; totalSupply: string; treasuryBalance?: string | null; uiMultiplier?: string | null }
) {
  await env.DB.prepare(
    `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`
  )
    .bind(tokenId, opts.ts, opts.block, hash(`snap${tokenId}-${opts.block}`), opts.treasuryBalance ?? null, opts.totalSupply, opts.uiMultiplier ?? null)
    .run();
}

async function seedIncident(tokenId: number, type: string, resolved: 0 | 1, openedAt = '2026-09-14T00:00:00.000Z') {
  await env.DB.prepare(`INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (?, ?, ?, '{}', ?)`)
    .bind(tokenId, openedAt, type, resolved)
    .run();
}

async function seedGap(fromBlock: number, toBlock: number, resolved: 0 | 1 = 0) {
  await env.DB.prepare(`INSERT INTO gaps (from_block, to_block, reason, resolved) VALUES (?, ?, 'test-gap', ?)`).bind(fromBlock, toBlock, resolved).run();
}

async function summaryRow(tokenId: number): Promise<any> {
  return env.DB.prepare('SELECT * FROM public_token_summary WHERE token_id = ?').bind(tokenId).first();
}

async function siteSnapshotRow(): Promise<{ json: string; as_of_time: string; as_of_block: number } | null> {
  return (await env.DB.prepare('SELECT json, as_of_time, as_of_block FROM public_site_snapshot WHERE id = 1').first()) as any;
}

/** Counts D1 round trips (first/all/run executions) and batch() calls. Statements prepared only for batch()
 * are not round trips: batch executes them in one binding call. */
function countingDb(db: D1Database) {
  const counts = { roundTrips: 0, batches: 0 };
  const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(st, p) {
        if (p === 'first' || p === 'all' || p === 'run')
          return (...a: unknown[]) => {
            counts.roundTrips++;
            return (st as any)[p](...a);
          };
        if (p === 'bind') return (...a: unknown[]) => wrapStmt((st as any).bind(...a));
        return Reflect.get(st, p);
      },
    });
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'batch')
        return (stmts: D1PreparedStatement[]) => {
          counts.batches++;
          return (target as any).batch(stmts);
        };
      if (prop === 'prepare') return (sql: string) => wrapStmt((target as any).prepare(sql));
      return Reflect.get(target, prop, receiver);
    },
  }) as D1Database;
  return { proxy, counts };
}

describe('materializeTick — bucket phase (batch-first)', () => {
  beforeEach(async () => {
    await resetDb();
    await seedTestTokens();
    await seedMaterializerWatermark(0);
  });

  it('aggregates only the dirty ranges, batch-first, and advances the materializer watermark', async () => {
    // token 1: 3 mints in bucket 10 (block 360000..360100, values 5e18/7e18/9e18), 1 burn in bucket 11
    // (block 396000, value 2e18). token 2: 2 issues in bucket 10.
    await seedEvent(1, 360_000, 'mint', 5n * 10n ** 18n);
    await seedEvent(1, 360_050, 'mint', 7n * 10n ** 18n);
    await seedEvent(1, 360_100, 'mint', 9n * 10n ** 18n);
    await seedEvent(1, 396_000, 'burn', 2n * 10n ** 18n);
    await seedEvent(2, 360_010, 'issue', 1n * 10n ** 18n);
    await seedEvent(2, 360_020, 'issue', 3n * 10n ** 18n);

    // ingest_dirty rows covering exactly those ranges: token 1's collapsed range spans buckets 10 and 11,
    // token 2's stays within bucket 10.
    await seedDirty(1, 360_000, 396_000);
    await seedDirty(2, 360_000, 360_100);

    const { proxy, counts } = countingDb(env.DB);
    const r = await materializeTick(proxy, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    expect(r.bucketsTouched).toBe(3); // (1,10), (1,11), (2,10)

    const row = await bucketRow(1, 10);
    expect(row.mint_count).toBe(3);
    expect(row.mint_amount).toBe((21n * 10n ** 18n).toString()); // 5+7+9 amounts as bigint TEXT, summed in code

    const burnRow = await bucketRow(1, 11);
    expect(burnRow.burn_count).toBe(1);
    expect(burnRow.burn_amount).toBe((2n * 10n ** 18n).toString());

    const issueRow = await bucketRow(2, 10);
    expect(issueRow.issue_count).toBe(2);
    expect(issueRow.issue_amount).toBe((4n * 10n ** 18n).toString());

    // public_token_summary starts empty, so this pass also takes phase 2's bootstrap branch (refreshSet =
    // every registry token, {1,2}). Round trips for this scenario: watermark(1) + dirty rows(1) + events
    // chunk(1) + bootstrap COUNT(1) + tokens identity(1) + read#2 events_buckets windows chunk(1) + read#3
    // incidents-scoped chunk(1) + read#4 gaps(1) + read#5 unprocessed queue(1) + read#7 last global event(1)
    // + read#8 full-history proof rows(1) + the record of use's meta (1, control-record.ts) = 12. read#1's
    // per-token snapshot reads are a db.batch, so they are not counted here.
    //
    // That batch makes the pass two batch() calls (read-batch + shared write-batch), not one. N individual
    // `.first()` calls would hold batches at one, but a 192-token bootstrap would then issue 192 round trips
    // for one read and time out fetch-trigger.test.ts and token-seed-budget.test.ts.
    expect(counts.roundTrips).toBeLessThanOrEqual(12);
    // 3 = read#1 point reads + read#1b supply N days ago + the shared final write
    expect(counts.batches).toBe(3);

    // watermark advanced to max(id) read:
    const wm = await watermarkRow();
    expect(wm?.last_id).toBeGreaterThan(0);
  });

  it('re-running with no new dirty rows is a no-op (idempotent, 0 writes)', async () => {
    await seedEvent(1, 100_000, 'mint', 1n * 10n ** 18n);
    await seedDirty(1, 100_000, 100_000);

    const first = await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);
    expect(first.bucketsTouched).toBe(1);

    const { proxy, counts } = countingDb(env.DB);
    const second = await materializeTick(proxy, '2026-09-14T07:00:00.000Z', 400_000, 400_000);
    expect(second.bucketsTouched).toBe(0);
    expect(counts.batches).toBe(0);
  });

  it('a populated bucket is recomputed absolutely from events, not incremented', async () => {
    // pre-populate (1,10) with WRONG values, as if a stale/prior pass had left it corrupted.
    await env.DB.prepare(
      `INSERT INTO events_buckets (token_id, bucket, mint_count, mint_amount, updated_at) VALUES (1, 10, 99, '999', '2026-09-01T00:00:00.000Z')`
    ).run();

    await seedEvent(1, 360_000, 'mint', 5n * 10n ** 18n);
    await seedDirty(1, 360_000, 360_000);

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const row = await bucketRow(1, 10);
    expect(row.mint_count).toBe(1); // NOT 99 + 1 — an absolute recompute, not an increment
    expect(row.mint_amount).toBe((5n * 10n ** 18n).toString()); // NOT '999' + new value
  });

  it('kind=transfer rows never enter buckets', async () => {
    await seedEvent(1, 360_000, 'mint', 5n * 10n ** 18n);
    await seedEvent(1, 360_010, 'transfer', 1000n * 10n ** 18n);
    await seedDirty(1, 360_000, 360_010);

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const row = await bucketRow(1, 10);
    expect(row.mint_count).toBe(1);
    expect(row.mint_amount).toBe((5n * 10n ** 18n).toString());
    expect(row.burn_count).toBe(0);
    expect(row.issue_count).toBe(0);
    expect(row.redeem_count).toBe(0);
  });

  // A touched bucket whose recompute finds no matching events (upstream reclassified or removed them) must be
  // zeroed, not left stale or skipped: materialize.ts's `emptyAgg` path.
  it('a touched bucket whose recompute finds zero events gets zeroed (emptyAgg path)', async () => {
    await seedEvent(1, 360_000, 'mint', 5n * 10n ** 18n);
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const populated = await bucketRow(1, 10);
    expect(populated.mint_count).toBe(1);
    expect(populated.mint_amount).toBe((5n * 10n ** 18n).toString());

    // The event is gone, but the same bucket is touched again via a new dirty marker for a different block
    // (UNIQUE(token_id, from_block) forbids reusing 360_000).
    await env.DB.prepare('DELETE FROM events WHERE token_id = 1').run();
    await seedDirty(1, 360_050, 360_050); // still bucket 10

    await materializeTick(env.DB, '2026-09-14T07:00:00.000Z', 400_000, 400_000);

    const zeroed = await bucketRow(1, 10);
    expect(zeroed.mint_count).toBe(0);
    expect(zeroed.mint_amount).toBe('0');
  });
});

describe('groupEventsIntoBuckets export sanity (bucket math constant)', () => {
  it('BUCKET_BLOCKS is 36_000', () => {
    expect(BUCKET_BLOCKS).toBe(36_000);
  });
});

describe('materializeTick — summary phase (public_token_summary + public_site_snapshot)', () => {
  beforeEach(async () => {
    await resetDb();
    await seedTestTokens();
    await seedMaterializerWatermark(0);
  });

  it('a dirty token gets a summary row with all three axes populated', async () => {
    await seedSnapshot(1, {
      block: 390_000,
      ts: '2026-09-14T05:00:00.000Z',
      totalSupply: (100n * 10n ** 18n).toString(),
      treasuryBalance: (40n * 10n ** 18n).toString(),
    });
    await seedEvent(1, 360_000, 'mint', 1n * 10n ** 18n);
    await seedEvent(1, 360_010, 'mint', 1n * 10n ** 18n);
    await seedEvent(1, 360_020, 'mint', 1n * 10n ** 18n);
    await seedDirty(1, 360_000, 360_020);

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const row = await summaryRow(1);
    expect(row.state_as_of_block).toBe(390_000);
    expect(row.total_supply).toBe((100n * 10n ** 18n).toString());
    expect(row.treasury_balance).toBe((40n * 10n ** 18n).toString());
    expect(row.ledger_as_of_block).toBe(400_000); // nothing left unprocessed in the queue
    expect(row.ledger_coverage_24h).toBe('complete');
    expect(row.events_7d).toBe(3);
    expect(row.flags).toBe('[]');
  });

  it('a token with no snapshot ever gets NULL state fields, never fabricated zeros', async () => {
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const row = await summaryRow(1);
    expect(row.state_as_of_block).toBeNull();
    expect(row.state_as_of_time).toBeNull();
    expect(row.total_supply).toBeNull();
    expect(row.treasury_balance).toBeNull();
  });

  // Checked against sqlite3 with the real idx_snap_token_block index: an untied `ORDER BY block DESC LIMIT 1`
  // already returns the higher-id row here, because a reverse index walk visits descending rowid within equal
  // blocks. So this does not prove the `, id DESC` tiebreak is needed; it pins the contract (highest id wins
  // on a tie), which should hold by the query's semantics rather than by whatever plan SQLite picks.
  it('two balance_snapshots rows sharing a block publish the higher-id row (`ORDER BY block DESC, id DESC`)', async () => {
    await seedSnapshot(1, { block: 390_000, ts: '2026-09-14T05:00:00.000Z', totalSupply: '100' }); // lower id
    await seedSnapshot(1, { block: 390_000, ts: '2026-09-14T05:00:01.000Z', totalSupply: '200' }); // same block, inserted after (higher id) — e.g. a rebaseline's forced baseline row landing at the same anchor
    await seedDirty(1, 360_000, 360_000);

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const row = await summaryRow(1);
    expect(row.total_supply).toBe('200'); // the higher-id row, not whichever the untied index walk reached first
  });

  it('an open incident puts its type into flags; resolving it clears flags on the next pass (flagged-in-summary self-heal)', async () => {
    await seedIncident(1, 'r0a_divergence', 0);

    // First pass is bootstrap (summary empty): every registry token gets a row, so token 1's open incident is
    // picked up with no dirty row.
    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);
    const row1 = await summaryRow(1);
    expect(JSON.parse(row1.flags)).toEqual(['r0a_divergence']);

    // Resolve it with no new dirty row for token 1. The second pass is not bootstrap, so only the
    // flaggedInSummary source (token 1's stale non-'[]' flags from pass 1) re-includes it in the refresh set.
    await env.DB.prepare(`UPDATE integrity_incidents SET resolved = 1 WHERE token_id = 1`).run();
    await materializeTick(env.DB, '2026-09-14T07:00:00.000Z', 400_000, 400_000);

    const row2 = await summaryRow(1);
    expect(row2.flags).toBe('[]');
  });

  it('multiple distinct open incident types are sorted and deduped into flags', async () => {
    await seedIncident(1, 'r0a_divergence', 0);
    await seedIncident(1, 'r0a_divergence', 0, '2026-09-14T01:00:00.000Z'); // duplicate type, still open
    await seedIncident(1, 'collector_error', 0);

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const row = await summaryRow(1);
    expect(JSON.parse(row.flags)).toEqual(['collector_error', 'r0a_divergence']); // sorted, deduped
  });

  it('an unresolved gap overlapping the window forces ledger_coverage to gap on every token', async () => {
    await seedDirty(1, 360_000, 360_000);
    await seedGap(500_000, 510_000, 0); // unresolved, overlaps both the 24h and 7d windows at cursor=1_000_000

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 1_000_000, 1_000_000);

    const row = await summaryRow(1);
    expect(row.ledger_coverage_24h).toBe('gap');
    expect(row.ledger_coverage_7d).toBe('gap');
  });

  it('a RESOLVED gap does not force coverage=gap', async () => {
    await seedDirty(1, 360_000, 360_000);
    await seedGap(500_000, 510_000, 1); // resolved — must not affect coverage

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 1_000_000, 1_000_000);

    const row = await summaryRow(1);
    expect(row.ledger_coverage_24h).not.toBe('gap');
  });

  it('an unprocessed ingest_dirty tail caps ledger_as_of_block and forces partial coverage for that token only', async () => {
    // MAX_DIRTY_ROWS_PER_PASS filler rows for token 2 (ids 1..200) are consumed this pass; one more row (id
    // 201), for token 1, with a from_block deep below cursor, falls past the bounded read: read #5 (the
    // unprocessed-queue read) sees it.
    const fillerStatements = [];
    for (let i = 1; i <= MAX_DIRTY_ROWS_PER_PASS; i++) {
      fillerStatements.push(env.DB.prepare('INSERT INTO ingest_dirty (token_id, from_block, to_block) VALUES (2, ?, ?)').bind(i, i));
    }
    await env.DB.batch(fillerStatements);
    await seedDirty(1, 200_000, 200_000);

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const row1 = await summaryRow(1);
    expect(row1.ledger_as_of_block).toBe(199_999); // min(cursor, unprocessed.from_block - 1)
    expect(row1.ledger_coverage_24h).toBe('partial'); // 400_000 - 199_999 > PARTIAL_SLACK_BLOCKS

    const row2 = await summaryRow(2);
    expect(row2.ledger_as_of_block).toBe(400_000); // token 2's own queue was fully drained this pass
    expect(row2.ledger_coverage_24h).toBe('complete');
  }, 60_000);

  it('last_event_block is derived from MAX(block), not MAX(id): a later row with a lower block does not regress it', async () => {
    await seedEvent(1, 390_000, 'mint', 1n); // live ingest: lower id, higher block
    await seedEvent(1, 100_000, 'mint', 1n); // inserted afterward (higher id) but a historically earlier block
    await seedDirty(1, 100_000, 100_000);

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const site = await siteSnapshotRow();
    const parsed = JSON.parse(site!.json);
    expect(parsed.last_event_block).toBe(390_000); // the highest BLOCK, not the highest id
  });

  it('the site JSON carries control: null until the role registry has been read', async () => {
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);
    expect(JSON.parse((await siteSnapshotRow())!.json).control).toBeNull();
  });

  it("the site JSON carries Robinhood's record of use once the registry has been read", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO collector_meta (key, value) VALUES ('control_events_cursor', '399000') ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
      env.DB.prepare("INSERT INTO collector_meta (key, value) VALUES ('control_events_live', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
      env.DB.prepare("INSERT INTO collector_meta (key, value) VALUES ('control_events_read_at', '2026-09-14T05:55:00.000Z') ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
      env.DB.prepare(
        "INSERT INTO control_events (tx_hash, log_index, block, ts, contract, event, role, account, sender) VALUES ('0x01', 0, 43543, '2026-06-08T20:01:33.000Z', '0xe10b6f6b275de231345c20d14ab812db62151b00', 'Blocked', NULL, '0x19aa5fe80d33a56d56c78e82ea5e50e5d80b4dff', NULL)"
      ),
    ]);
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);
    const control = JSON.parse((await siteSnapshotRow())!.json).control;
    expect(control).toMatchObject({ read_through_block: 399_000, read_at: '2026-09-14T05:55:00.000Z', complete: true, blocked: { events: 1, addresses: 1 } });
  });

  it('with the record read, a pass on a recount day adds two round trips and one batch, and writes only in its final batch', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO collector_meta (key, value) VALUES ('control_events_cursor', '399000') ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
      env.DB.prepare("INSERT INTO collector_meta (key, value) VALUES ('control_events_live', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
      env.DB.prepare("INSERT INTO collector_meta (key, value) VALUES ('control_events_read_at', '2026-09-14T05:55:00.000Z') ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
    ]);
    await seedDirty(1, 360_000, 360_000);
    const { proxy, counts } = countingDb(env.DB);
    await materializeTick(proxy, '2026-09-14T06:00:00.000Z', 400_000, 400_000);
    // 11 as below, + the record's meta read + the day's burns recount = 13; + the record's read batch = 4.
    expect(counts.roundTrips).toBeLessThanOrEqual(13);
    expect(counts.batches).toBe(4);
    expect(await env.DB.prepare("SELECT 1 FROM collector_meta WHERE key = 'control_burns'").first()).not.toBeNull();
  });

  it('site snapshot row id=1 carries every summary row, in exactly three db.batch calls', async () => {
    await seedDirty(1, 360_000, 360_000);

    const { proxy, counts } = countingDb(env.DB);
    const r = await materializeTick(proxy, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    expect(r.siteSnapshotWritten).toBe(true);
    expect(counts.batches).toBe(3); // read#1's own batch of point reads + read#1b (+1: supply N days ago batch) + the one shared final write — see read#1's own doc comment for why

    const site = await siteSnapshotRow();
    expect(site).not.toBeNull();
    const parsed = JSON.parse(site!.json);
    const summaryCount = ((await env.DB.prepare('SELECT COUNT(*) as n FROM public_token_summary').first()) as any).n;
    expect(parsed.tokens.length).toBe(summaryCount);
    expect(parsed.as_of_block).toBe(400_000);
  });

  it('bootstrap: with an empty summary table, every registry token gets a row in one pass', async () => {
    await env.DB.prepare(
      `INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (3, ?, 'TOK3', 18, 'treasury', '[]')`
    )
      .bind(TOKEN3_ADDR)
      .run();
    await seedDirty(1, 360_000, 360_000); // only ONE token has any dirty-queue reason to be touched

    const r = await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    expect(r.summariesRefreshed).toBe(3);
    expect(await summaryRow(1)).not.toBeNull();
    expect(await summaryRow(2)).not.toBeNull();
    expect(await summaryRow(3)).not.toBeNull();
  });

  it('a non-bootstrap pass with nothing to refresh (no dirty tokens, boundary exit, incidents or flags) is a no-op with no batch', async () => {
    // The first pass bootstraps (summary empty), so the second is past the bootstrap branch with nothing to
    // do.
    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const { proxy, counts } = countingDb(env.DB);
    const r = await materializeTick(proxy, '2026-09-14T07:00:00.000Z', 400_000, 400_000); // same cursorBlock — no boundary exit either

    expect(r.summariesRefreshed).toBe(0);
    expect(r.siteSnapshotWritten).toBe(false);
    expect(counts.batches).toBe(0);
  });

  it('refreshes a quiet token whose only news is a fresh snapshot', async () => {
    const T0 = '2026-09-14T06:00:00.000Z';
    const T1 = '2026-09-14T07:00:00.000Z';
    const oldSupply = (100n * 10n ** 18n).toString();
    const newSupply = (105n * 10n ** 18n).toString();
    await seedSnapshot(1, { block: 390_000, ts: T0, totalSupply: oldSupply });
    await seedSnapshot(2, { block: 390_000, ts: T0, totalSupply: oldSupply });
    await materializeTick(env.DB, T0, 400_000, 400_000); // bootstrap

    // What takeSnapshots writes for token 1 an hour later: a new row plus the denormalized ts.
    await seedSnapshot(1, { block: 391_000, ts: T1, totalSupply: newSupply });
    await env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = 1').bind(T1).run();

    const r = await materializeTick(env.DB, T1, 400_000, 400_000);

    const row = await summaryRow(1);
    expect(row.total_supply).toBe(newSupply);
    expect(row.state_as_of_time).toBe(T1);
    expect(r.summariesRefreshed).toBeGreaterThanOrEqual(1);
  });

  it('WINDOW_24H_BLOCKS/PARTIAL_SLACK_BLOCKS export sanity', () => {
    expect(WINDOW_24H_BLOCKS).toBe(855_000);
    expect(PARTIAL_SLACK_BLOCKS).toBe(36_000);
  });
});

/**
 * Integration: materializeTick wired into a real tick via step 6b (runTickFast). Same scenario as
 * tick.test.ts's end-to-end test (real 192-token REGISTRY, ADBE mint+issue / ABCL transfer, the other 190
 * pre-seeded with a baseline so only ADBE/ABCL are due). It proves the wiring (step 6b runs
 * materializeTick and its note segment lands in the tick's note), not materializeTick's logic or
 * runTick's orchestration.
 */
describe('materializeTick — wired into a real tick via runTickFast (integration)', () => {
  const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
  const ADBE_ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
  const ADBE_TREASURY = '0xcfaece2151502da2a21d47234ae1f08618a60a94';
  const ABCL_ADDR = '0x3139d77ace0cbaa5bdfd38bd1f1911a794af0b0e';
  const USER_A = '0x1111111111111111111111111111111111111a11';
  const USER_B = '0x2222222222222222222222222222222222222a22';
  const USER_C = '0x3333333333333333333333333333333333333a33';

  const erc20 = parseAbi(['function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)']);
  const u256 = (n: bigint) => padHex(toHex(n), { size: 32 });
  const totalSupplySelector = encodeFunctionData({ abi: erc20, functionName: 'totalSupply' }).slice(0, 10).toLowerCase();
  const BALANCE_OF_SELECTOR = encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [ZERO_ADDR as `0x${string}`] })
    .slice(0, 10)
    .toLowerCase();

  const ANCHOR_NUM = 2_000_100n;
  const CURSOR_SEED = 2_000_095n;
  const NOW_OFF_HOUR = '2026-09-02T14:37:00.000Z';
  const PAST_TS = '2026-09-02T14:27:00.000Z';
  const ANCHOR_HASH = hash('anchor2000100-t5');

  function addrTopic(addr: string): string {
    return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
  }
  function valueData(v: bigint): string {
    return '0x' + v.toString(16).padStart(64, '0');
  }

  function buildPubClient() {
    return createPublicClient({
      transport: custom({
        request: async ({ method, params }: any) => {
          if (method === 'eth_getBlockByNumber') throw new Error(`resolveAnchors must not call pub/logs for getBlock: ${JSON.stringify(params)}`);
          if (method === 'eth_getLogs') {
            return [
              {
                address: ADBE_ADDR,
                blockHash: hash('block2000097-t5'),
                blockNumber: numberToHex(2_000_097n),
                data: valueData(5n),
                logIndex: numberToHex(0n),
                topics: [TRANSFER_TOPIC, addrTopic(ZERO_ADDR), addrTopic(ADBE_TREASURY)],
                transactionHash: hash('tx-mint-t5'),
              },
              {
                address: ADBE_ADDR,
                blockHash: hash('block2000098-t5'),
                blockNumber: numberToHex(2_000_098n),
                data: valueData(2n),
                logIndex: numberToHex(0n),
                topics: [TRANSFER_TOPIC, addrTopic(ADBE_TREASURY), addrTopic(USER_A)],
                transactionHash: hash('tx-issue-t5'),
              },
              {
                address: ABCL_ADDR,
                blockHash: hash('block2000099-t5'),
                blockNumber: numberToHex(2_000_099n),
                data: valueData(3n),
                logIndex: numberToHex(0n),
                topics: [TRANSFER_TOPIC, addrTopic(USER_B), addrTopic(USER_C)],
                transactionHash: hash('tx-transfer-t5'),
              },
            ];
          }
          throw new Error(`unmocked method on pub client: ${method}`);
        },
      }),
    });
  }

  function buildPinnedClient() {
    return createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe') return { number: numberToHex(ANCHOR_NUM - 10n), hash: hash('safe-t5') };
              if (tag === 'finalized') return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
              throw new Error(`unexpected eth_getBlockByNumber tag/number on pinned client: ${JSON.stringify(params)}`);
            }
            if (method !== 'eth_call') throw new Error(`unmocked method on pinned client: ${method}`);
            const { to, data } = params[0];
            const toLower = (to as string).toLowerCase();
            const selector = (data as string).slice(0, 10).toLowerCase();
            if (toLower === ADBE_ADDR && selector === totalSupplySelector) return u256(1_000_000n);
            if (toLower === ADBE_ADDR && selector === BALANCE_OF_SELECTOR) return u256(500_000n);
            if (toLower === ABCL_ADDR && selector === totalSupplySelector) return u256(2_000_000n);
            if (toLower === ABCL_ADDR && selector === BALANCE_OF_SELECTOR) return u256(250_000n);
            if ((toLower === ADBE_ADDR || toLower === ABCL_ADDR) && selector !== totalSupplySelector && selector !== BALANCE_OF_SELECTOR) {
              throw new Error('execution reverted'); // multiplier selector: legitimate "no multiplier"
            }
            throw new Error(`unmocked eth_call selector ${selector} on ${toLower} — expected only ADBE/ABCL to be due this tick`);
          },
        },
        { retryCount: 0 }
      ),
    });
  }

  async function resetTickDb() {
    const statements = (schema as string)
      .split(';')
      .map((s: string) => s.trim())
      .filter((s: string) => s.length > 0)
      .map((s: string) => s.replace(/\s+/g, ' '));
    for (const stmt of statements) await env.DB.exec(stmt);
    for (const table of [
      'token_history_proof',
      'token_days',
      'public_token_series',
      'tokens',
      'cursors',
      'events',
      'balance_snapshots',
      'anomalies',
      'integrity_incidents',
      'gaps',
      'ticks',
      'alerts_outbox',
      'ingest_dirty',
      'dirty_watermarks',
      'events_buckets',
      'public_token_summary',
      'public_site_snapshot',
    ]) {
      await env.DB.exec(`DELETE FROM ${table}`);
    }
  }

  async function seedCursor(lastBlock: bigint, lastBlockHash: string) {
    await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
      .bind(Number(lastBlock), lastBlockHash, '2026-09-02T14:00:00.000Z')
      .run();
  }

  // Also stamps last_snapshot_ts, which takeSnapshots' needs-baseline gate reads (mirrors tick.test.ts's
  // seedRegistryWithExistingBaselines).
  async function seedRegistryWithExistingBaselines(): Promise<{ adbeId: number; abclId: number }> {
    const tokenIdByAddr = await seedTokens(env.DB);
    const others = REGISTRY.filter((e) => e.address !== ADBE_ADDR && e.address !== ABCL_ADDR);
    const statements = others.flatMap((e) => {
      const id = tokenIdByAddr.get(e.address)!;
      return [
        env.DB
          .prepare(
            `INSERT INTO balance_snapshots
               (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
             VALUES (?, ?, 1, ?, NULL, '0', NULL, 1, 1)`
          )
          .bind(id, PAST_TS, hash('preseed-t5')),
        env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(PAST_TS, id),
      ];
    });
    await env.DB.batch(statements);
    return { adbeId: tokenIdByAddr.get(ADBE_ADDR)!, abclId: tokenIdByAddr.get(ABCL_ADDR)! };
  }

  function testEnv(): Env {
    return {
      DB: env.DB,
      RH_RPC: 'https://unused.invalid',
      ALCHEMY_KEY: undefined,
      ANCHOR_MODE: 'alchemy-finalized',
      TELEGRAM_BOT_TOKEN: undefined,
      TELEGRAM_CHAT_ID: undefined,
    };
  }

  beforeEach(async () => {
    await resetTickDb();
    await seedCursor(CURSOR_SEED, hash('cursor2000095-t5'));
  });

  it('a real tick runs materializeTick as step 6b: the note carries "materialize buckets=" and public_token_summary gets populated', async () => {
    await seedRegistryWithExistingBaselines();
    const clients: Clients = { pinned: buildPinnedClient(), logs: buildPubClient() };

    const result = await runTickFast(env.DB, clients, testEnv(), NOW_OFF_HOUR);

    expect(result.ok).toBe(true);
    expect(result.note).toMatch(/materialize buckets=\d+ summaries=\d+/);
    expect(result.note).toMatch(/history proof: \d+ match, \d+ mismatch, \d+ ledger-behind/);

    const summaryCount = ((await env.DB.prepare('SELECT COUNT(*) as n FROM public_token_summary').first()) as any).n;
    expect(summaryCount).toBe(REGISTRY.length); // bootstrap pass: every registry token gets a row

    const site = (await env.DB.prepare('SELECT json FROM public_site_snapshot WHERE id = 1').first()) as any;
    expect(site).not.toBeNull();
    expect(JSON.parse(site.json).tokens.length).toBe(REGISTRY.length);
  }, 60_000);
});

describe('materializeTick — coverage is judged against the chain head, not only the cursor', () => {
  const T1 = '2026-09-14T06:00:00.000Z';
  const T2 = '2026-09-14T07:00:00.000Z';
  const T3 = '2026-09-14T08:00:00.000Z';
  const SLACK = PARTIAL_SLACK_BLOCKS;

  beforeEach(async () => {
    await resetDb();
    await seedTestTokens();
    await seedMaterializerWatermark(0);
  });

  it('a ledger caught up to the head is complete', async () => {
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, T1, 400_000, 400_000);
    expect((await summaryRow(1)).ledger_coverage_24h).toBe('complete');
  });

  it('a cursor that is current but trails the head by more than the slack degrades to partial', async () => {
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, T1, 400_000, 400_000 + SLACK + 1);
    const row = await summaryRow(1);
    expect(row.ledger_coverage_24h).toBe('partial');
    expect(row.ledger_coverage_7d).toBe('partial');
  });

  it('trailing the head by exactly the slack is still complete', async () => {
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, T1, 400_000, 400_000 + SLACK);
    expect((await summaryRow(1)).ledger_coverage_24h).toBe('complete');
  });

  it('an unknown head is never reported as complete', async () => {
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, T1, 400_000, null);
    const row = await summaryRow(1);
    expect(row.ledger_coverage_24h).toBe('partial');
    expect(row.ledger_coverage_7d).toBe('partial');
  });

  it('an unresolved gap still wins over a lagging or unknown head', async () => {
    await seedDirty(1, 360_000, 360_000);
    await seedGap(500_000, 510_000, 0);
    await materializeTick(env.DB, T1, 1_000_000, null);
    expect((await summaryRow(1)).ledger_coverage_24h).toBe('gap');
  });

  it('a head behind the cursor does not make the ledger look further behind than the cursor says', async () => {
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, T1, 400_000, 100_000);
    expect((await summaryRow(1)).ledger_coverage_24h).toBe('complete');
  });

  it('re-publishes already-materialized tokens when the head runs away, with no new ledger activity, and again when it recovers', async () => {
    await seedDirty(1, 360_000, 360_000);
    await materializeTick(env.DB, T1, 400_000, 400_000);
    expect((await summaryRow(2)).ledger_coverage_24h).toBe('complete'); // bootstrap pass covers every token

    // Ingestion stalls: no dirty rows, cursor frozen, the chain moves on.
    const stalled = await materializeTick(env.DB, T2, 400_000, 400_000 + 3 * SLACK);
    expect(stalled.summariesRefreshed).toBeGreaterThan(0);
    expect((await summaryRow(1)).ledger_coverage_24h).toBe('partial');
    expect((await summaryRow(2)).ledger_coverage_24h).toBe('partial');

    // Stable while still behind: nothing left to flip, so the pass writes nothing.
    const { proxy, counts } = countingDb(env.DB);
    const quiet = await materializeTick(proxy, T3, 400_000, 400_000 + 3 * SLACK);
    expect(quiet.summariesRefreshed).toBe(0);
    expect(counts.batches).toBe(0);

    // Ingestion catches up.
    await materializeTick(env.DB, '2026-09-14T09:00:00.000Z', 400_000 + 3 * SLACK, 400_000 + 3 * SLACK);
    expect((await summaryRow(1)).ledger_coverage_24h).toBe('complete');
    expect((await summaryRow(2)).ledger_coverage_24h).toBe('complete');
  }, 60_000);
});

describe('summary history and activity', () => {
  const NOW = '2026-09-14T06:00:00.000Z';
  const DAY_MS = 86_400_000;
  const agoIso = (days: number) => new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
  // currentBucket = 100, so bucket 70 sits inside the 7d window (> 100 - 168) but outside the 24h one.
  const CURSOR = 100 * BUCKET_BLOCKS + 5;

  beforeEach(async () => {
    await resetDb();
    await seedTestTokens();
    await seedMaterializerWatermark(0);
  });

  async function seedPricedSnapshot(
    tokenId: number,
    opts: { block: number; ts: string; totalSupply: string; price?: { answer: string; decimals: number; updatedAt: number; paused: number } }
  ) {
    await env.DB.prepare(
      `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, is_baseline, finalized,
         price_answer, price_decimals, price_updated_at, price_paused)
       VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)`
    )
      .bind(
        tokenId,
        opts.ts,
        opts.block,
        hash(`psnap${tokenId}-${opts.block}`),
        opts.totalSupply,
        opts.price?.answer ?? null,
        opts.price?.decimals ?? null,
        opts.price?.updatedAt ?? null,
        opts.price?.paused ?? null
      )
      .run();
  }

  async function seedBucket(
    tokenId: number,
    bucket: number,
    v: { mint?: [number, bigint]; burn?: [number, bigint]; issue?: [number, bigint]; redeem?: [number, bigint] }
  ) {
    const [mc, ma] = v.mint ?? [0, 0n];
    const [bc, ba] = v.burn ?? [0, 0n];
    const [ic, ia] = v.issue ?? [0, 0n];
    const [rc, ra] = v.redeem ?? [0, 0n];
    await env.DB.prepare(
      `INSERT INTO events_buckets (token_id, bucket, mint_count, mint_amount, burn_count, burn_amount,
         issue_count, issue_amount, redeem_count, redeem_amount, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(tokenId, bucket, mc, ma.toString(), bc, ba.toString(), ic, ia.toString(), rc, ra.toString(), NOW)
      .run();
  }

  it('copies the latest snapshot price into the summary', async () => {
    await seedPricedSnapshot(1, {
      block: 390_000,
      ts: agoIso(0.1),
      totalSupply: '1000',
      price: { answer: '23791728091', decimals: 8, updatedAt: 1791206126, paused: 0 },
    });
    await materializeTick(env.DB, NOW, 400_000, 400_000);

    const row = await summaryRow(1);
    expect(row.price_answer).toBe('23791728091');
    expect(row.price_decimals).toBe(8);
    expect(row.price_updated_at).toBe(1791206126);
    expect(row.price_paused).toBe(0);
  });

  it('supply_7d_ago is the newest snapshot at or before now-7d, NULL without one', async () => {
    await seedPricedSnapshot(1, { block: 100_000, ts: agoIso(10), totalSupply: '111' }); // A
    await seedPricedSnapshot(1, { block: 200_000, ts: agoIso(8), totalSupply: '222' }); // B
    await seedPricedSnapshot(1, { block: 390_000, ts: agoIso(0), totalSupply: '333' }); // C
    await seedPricedSnapshot(2, { block: 300_000, ts: agoIso(2), totalSupply: '444' });
    await seedPricedSnapshot(2, { block: 390_000, ts: agoIso(0), totalSupply: '555' });

    await materializeTick(env.DB, NOW, 400_000, 400_000);

    const t1 = await summaryRow(1);
    expect(t1.supply_7d_ago).toBe('222'); // B: newest at or before now-7d
    expect(t1.supply_30d_ago).toBeNull(); // nothing that old
    const t2 = await summaryRow(2);
    expect(t2.supply_7d_ago).toBeNull(); // less than 7 days of history: never a guess
    expect(t2.supply_30d_ago).toBeNull();
  });

  it('site JSON carries per-token figures and activity, aggregates and the sentence, plus one daily rollup row that a same-day pass overwrites', async () => {
    const price = { answer: '23791728091', decimals: 8, updatedAt: 1791206126, paused: 0 };
    await seedPricedSnapshot(1, { block: 200_000, ts: agoIso(8), totalSupply: '2000000000000000000000' });
    await seedPricedSnapshot(1, { block: 390_000, ts: agoIso(0), totalSupply: '1000000000000000000000', price });
    await seedPricedSnapshot(2, { block: 390_000, ts: agoIso(0), totalSupply: '5000000000000000000000' }); // no feed

    await materializeTick(env.DB, NOW, CURSOR, CURSOR);

    const parsed = JSON.parse((await siteSnapshotRow())!.json);
    expect(parsed.aggregates.priced_tokens).toBe(1);
    expect(parsed.aggregates.measured_7d).toBe(1);
    expect(parsed.aggregates.shrank_7d).toBe(1);
    expect(parsed.aggregates.total_usd).toBeCloseTo(1000 * 237.91728091, 4);
    expect(parsed.sentence).toBe('Over the last 7 days, the biggest fall in supply was TOK1 −50.0%.');
    for (const t of parsed.tokens) {
      expect(t.figures.ticker).toBe(t.ticker);
      expect(t.activity).toHaveProperty('net_supply_7d');
    }
    const t1 = parsed.tokens.find((t: any) => t.ticker === 'TOK1');
    expect(t1.figures.usd).toBeCloseTo(1000 * 237.91728091, 4);
    expect(parsed.tokens.find((t: any) => t.ticker === 'TOK2').figures.usd).toBeNull();

    const daily = async () => (await env.DB.prepare('SELECT * FROM public_site_daily').all()).results as any[];
    let rows = await daily();
    expect(rows).toHaveLength(1);
    expect(rows[0].day).toBe(NOW.slice(0, 10));
    expect(rows[0].priced_tokens).toBe(1);
    expect(rows[0].as_of_block).toBe(CURSOR);

    await seedDirty(1, 390_000, 390_000);
    await materializeTick(env.DB, '2026-09-14T09:00:00.000Z', CURSOR + 10, CURSOR + 10);
    rows = await daily();
    expect(rows).toHaveLength(1);
    expect(rows[0].as_of_time).toBe('2026-09-14T09:00:00.000Z');
    expect(rows[0].as_of_block).toBe(CURSOR + 10);
  });

  it('24h and 7d activity: counts from issue/redeem, net from mint minus burn', async () => {
    await seedBucket(1, 100, { mint: [1, 100n], issue: [1, 100n] });
    await seedBucket(1, 70, { burn: [1, 40n], redeem: [1, 40n] });

    await materializeTick(env.DB, NOW, CURSOR, CURSOR);

    const row = await summaryRow(1);
    expect(row.issues_24h).toBe(1);
    expect(row.redeems_24h).toBe(0);
    expect(row.net_supply_24h).toBe('100');
    expect(row.issues_7d).toBe(1);
    expect(row.redeems_7d).toBe(1);
    expect(row.net_supply_7d).toBe('60');
  });

  it('net supply can be negative', async () => {
    await seedBucket(1, 100, { burn: [1, 25n] });

    await materializeTick(env.DB, NOW, CURSOR, CURSOR);

    expect((await summaryRow(1)).net_supply_24h).toBe('-25');
  });
});

describe('full-history proof in the site JSON', () => {
  beforeEach(async () => {
    await resetDb();
    await seedTestTokens();
    await seedMaterializerWatermark(0);
  });

  it("carries the counts site-wide and each token's own state, null where no check has run", async () => {
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (3, ?, 'TOK3', 18, 'treasury', '[]')"
    ).bind(TOKEN3_ADDR).run();
    await env.DB.prepare(
      `INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES
         (1, 100, '5', '5', '0', 'match', '2026-09-14T05:00:00.000Z'),
         (2, 120, '5', '7', '-2', 'mismatch', '2026-09-14T05:10:00.000Z')`
    ).run();

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const parsed = JSON.parse((await siteSnapshotRow())!.json);
    // checked_at stays the newest (live pages read it); the overview's proof stamp reads the oldest
    // check and the span of blocks compared, so it never claims a fresher or single block.
    expect(parsed.history).toEqual({
      total: 2, match: 1, mismatch: 1, ledger_behind: 0, loading: 0, checked_at: '2026-09-14T05:10:00.000Z',
      oldest_checked_at: '2026-09-14T05:00:00.000Z', oldest_snap_block: 100, newest_snap_block: 120,
    });
    const byTicker = (t: string) => parsed.tokens.find((x: any) => x.ticker === t);
    expect(byTicker('TOK1').history).toEqual({ status: 'match', diff: '0', checked_at: '2026-09-14T05:00:00.000Z', snap_block: 100 });
    expect(byTicker('TOK2').history).toEqual({ status: 'mismatch', diff: '-2', checked_at: '2026-09-14T05:10:00.000Z', snap_block: 120 });
    expect(byTicker('TOK3').history).toBeNull();
  });

  // ANT on 2026-11-20: listed that morning, its history since launch loading until 04:20 the next day, and
  // meanwhile "does not reconcile, -27,046.13 ANT" in amber on its page and "203 / 204" on the home page.
  it('a token whose history backfill is not finished counts as loading, not as a mismatch, until its proof matches', async () => {
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (3, ?, 'TOK3', 18, 'treasury', '[]')"
    ).bind(TOKEN3_ADDR).run();
    await env.DB.prepare(
      `INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES
         (1, 100, '5', '5', '0', 'match', '2026-09-14T05:00:00.000Z'),
         (2, 120, '5', '7', '-2', 'mismatch', '2026-09-14T05:10:00.000Z'),
         (3, 120, '7', '7', '0', 'match', '2026-09-14T05:10:00.000Z')`
    ).run();
    // Token 2 is still loading; token 3 is verifying but already matches, so it no longer counts as loading.
    await env.DB.prepare(
      `INSERT INTO history_backfill (token_id, state, start_block, next_block, end_block, queued_at, updated_at) VALUES
         (1, 'done', NULL, NULL, NULL, '2026-09-14T00:00:00.000Z', '2026-09-14T00:00:00.000Z'),
         (2, 'queued', 10, 50, 120, '2026-09-14T00:00:00.000Z', '2026-09-14T05:00:00.000Z'),
         (3, 'verifying', 10, 121, 120, '2026-09-14T00:00:00.000Z', '2026-09-14T05:00:00.000Z')`
    ).run();

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const parsed = JSON.parse((await siteSnapshotRow())!.json);
    expect(parsed.history).toMatchObject({ total: 3, match: 2, mismatch: 0, ledger_behind: 0, loading: 1 });
    const byTicker = (t: string) => parsed.tokens.find((x: any) => x.ticker === t);
    expect(byTicker('TOK2').history).toEqual({ status: 'mismatch', diff: '-2', checked_at: '2026-09-14T05:10:00.000Z', snap_block: 120, loading: true });
    expect(byTicker('TOK3').history).toEqual({ status: 'match', diff: '0', checked_at: '2026-09-14T05:10:00.000Z', snap_block: 120 });
  });

  it('the block span covers only tokens that were compared: a ledger-behind row names no compared block', async () => {
    await env.DB.prepare(
      `INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES
         (1, 100, '5', '5', '0', 'match', '2026-09-14T05:00:00.000Z'),
         (2, 900, NULL, '7', NULL, 'ledger-behind', '2026-09-14T05:00:00.000Z')`
    ).run();

    await materializeTick(env.DB, '2026-09-14T06:00:00.000Z', 400_000, 400_000);

    const parsed = JSON.parse((await siteSnapshotRow())!.json);
    expect(parsed.history).toMatchObject({ total: 2, match: 1, ledger_behind: 1, oldest_snap_block: 100, newest_snap_block: 100, oldest_checked_at: '2026-09-14T05:00:00.000Z' });
  });
});
