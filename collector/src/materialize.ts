// `events_buckets`: the second consumer of the ingest_dirty queue. Any new consumer must be seeded at
// migration time, before its code deploys (see schema.sql's dirty_watermarks doc comment).
//
// Imports nothing from index.ts, so it stays importable by both the worker tick and
// scripts/backfill-buckets.ts.
//
// Phase 1: absolute bucket recompute from `events` for this pass's bounded slice of ingest_dirty
// (see groupEventsIntoBuckets). Phase 2: public_token_summary (state, ledger coverage, flags) and
// public_site_snapshot (the single row the api worker reads), computed for a refresh set that is a
// superset of the dirty tokens (see deriveRefreshSet). Both phases share one final `db.batch`, so a
// failure throws before any write lands; index.ts step 6b notes it and the next tick retries the range.

import { REGISTRY } from './registry.gen.js';
import { tokenFigures, siteAggregates, supplySentence } from './site-aggregates.js';
import { readControlRecord } from './control-record.js';
import { WINDOW_24H_BLOCKS, WINDOW_7D_BLOCKS } from './ledger-windows.js';
import { D1_IN_CLAUSE_BATCH, chunkArray } from './d1-batch.js';

const DECIMALS_BY_ADDRESS = new Map(REGISTRY.map((r) => [r.address, r.decimals]));

export const BUCKET_BLOCKS = 36_000; // ~1h nominal at ~0.1s/block; exact edges are published downstream (see METHODOLOGY.md)
export const MATERIALIZER_CONSUMER = 'materializer';
export const MAX_DIRTY_ROWS_PER_PASS = 200;

// How far a token's ledger_as_of_block may trail the chain head (the tick's anchor, or the cursor if
// that is ahead) before coverage degrades from 'complete' to 'partial'; one bucket wide so mid-bucket
// lag on a healthy tick reads as complete. The reference is the head, not the cursor: when ingestion
// stalls the cursor stops moving and a cursor-relative check would report 'complete' for the whole stall.
export const PARTIAL_SLACK_BLOCKS = 36_000;

export interface MaterializeResult {
  bucketsTouched: number;
  summariesRefreshed: number;
  siteSnapshotWritten: boolean;
  maxIdRead: number;
}

export interface BucketAgg {
  token_id: number;
  bucket: number;
  mint_count: number;
  mint_amount: bigint;
  burn_count: number;
  burn_amount: bigint;
  issue_count: number;
  issue_amount: bigint;
  redeem_count: number;
  redeem_amount: bigint;
}

/** The four issuance-relevant `events.kind` values buckets carry (see METHODOLOGY.md) — `transfer` (and
 * anything else this schema's `events.kind` doesn't currently define) is deliberately ignored. */
const BUCKET_KINDS = new Set(['mint', 'burn', 'issue', 'redeem']);

function emptyAgg(tokenId: number, bucket: number): BucketAgg {
  return {
    token_id: tokenId,
    bucket,
    mint_count: 0,
    mint_amount: 0n,
    burn_count: 0,
    burn_amount: 0n,
    issue_count: 0,
    issue_amount: 0n,
    redeem_count: 0,
    redeem_amount: 0n,
  };
}

/**
 * Pure; shared by materializeTick and scripts/backfill-buckets.ts so the bucket math has one
 * implementation. `kind='transfer'` rows are ignored: buckets carry only the four issuance kinds.
 */
export function groupEventsIntoBuckets(
  rows: readonly { token_id: number; block: number; kind: string; value: string }[]
): Map<string, BucketAgg> {
  const out = new Map<string, BucketAgg>();
  for (const r of rows) {
    if (!BUCKET_KINDS.has(r.kind)) continue;
    const bucket = Math.floor(r.block / BUCKET_BLOCKS);
    const key = `${r.token_id}:${bucket}`;
    let agg = out.get(key);
    if (!agg) {
      agg = emptyAgg(r.token_id, bucket);
      out.set(key, agg);
    }
    const value = BigInt(r.value);
    switch (r.kind) {
      case 'mint':
        agg.mint_count += 1;
        agg.mint_amount += value;
        break;
      case 'burn':
        agg.burn_count += 1;
        agg.burn_amount += value;
        break;
      case 'issue':
        agg.issue_count += 1;
        agg.issue_amount += value;
        break;
      case 'redeem':
        agg.redeem_count += 1;
        agg.redeem_amount += value;
        break;
    }
  }
  return out;
}

/** The one events_buckets write: an absolute UPSERT of a bucket's totals. Shared by materializeTick and
 * the history backfill's bucket rebuild (history-backfill.ts). */
export function bucketUpsertStatement(db: D1Database, agg: BucketAgg, nowIso: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO events_buckets (token_id, bucket, mint_count, mint_amount, burn_count, burn_amount,
         issue_count, issue_amount, redeem_count, redeem_amount, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(token_id, bucket) DO UPDATE SET mint_count=excluded.mint_count,
         mint_amount=excluded.mint_amount, burn_count=excluded.burn_count, burn_amount=excluded.burn_amount,
         issue_count=excluded.issue_count, issue_amount=excluded.issue_amount,
         redeem_count=excluded.redeem_count, redeem_amount=excluded.redeem_amount, updated_at=excluded.updated_at`
    )
    .bind(
      agg.token_id,
      agg.bucket,
      agg.mint_count,
      agg.mint_amount.toString(),
      agg.burn_count,
      agg.burn_amount.toString(),
      agg.issue_count,
      agg.issue_amount.toString(),
      agg.redeem_count,
      agg.redeem_amount.toString(),
      nowIso
    );
}

type LedgerCoverage = 'complete' | 'partial' | 'gap';

interface LatestSnapshot {
  block: number;
  ts: string;
  total_supply: string;
  treasury_balance: string | null;
  ui_multiplier: string | null;
  price_answer: string | null;
  price_decimals: number | null;
  price_updated_at: number | null;
  price_paused: number | null;
}

/** Shape of a public_token_summary row as stored (`flags` is JSON TEXT, parsed only when a row
 * is embedded into the site snapshot's `tokens` array, never for the UPSERT itself). */
interface SummaryRow {
  token_id: number;
  ticker: string;
  address: string;
  state_as_of_block: number | null;
  state_as_of_time: string | null;
  total_supply: string | null;
  treasury_balance: string | null;
  ui_multiplier: string | null;
  ledger_as_of_block: number;
  ledger_coverage_24h: LedgerCoverage;
  ledger_coverage_7d: LedgerCoverage;
  events_24h: number;
  events_7d: number;
  price_answer: string | null;
  price_decimals: number | null;
  price_updated_at: number | null;
  price_paused: number | null;
  supply_7d_ago: string | null;
  supply_30d_ago: string | null;
  issues_24h: number;
  redeems_24h: number;
  net_supply_24h: string;
  issues_7d: number;
  redeems_7d: number;
  net_supply_7d: string;
  flags: string;
  updated_at: string;
}

/**
 * The refresh set a pass must recompute public_token_summary for: this pass's dirty tokens plus
 * tokens whose summary can go stale with no new ledger activity:
 *   - boundaryExitTokens: events_24h/7d are rolling sums, so old events aging out of the windows
 *     need a refresh. Derived from how far `site_snapshot.as_of_block` (last pass) advanced to
 *     `cursorBlock`; with no site_snapshot there is no prior boundary and the source is skipped.
 *   - openIncidentTokens: a token flagged now needs `flags` populated without ledger movement.
 *   - flaggedInSummary: a token whose summary already has non-'[]' `flags` is re-examined every
 *     pass, so a resolved incident's type clears.
 *   - snapshottedTokens: a quiet token still gets a new balance snapshot every hour (supply,
 *     multiplier, price); any token snapshotted since the last pass's `as_of_time` is refreshed.
 *   - coverageFlipTokens: coverage depends on the chain head, which moves without ledger activity.
 *     While the ledger trails the head (`ledgerLagging`), tokens published as 'complete' are stale;
 *     once caught up, tokens published as 'partial' are. Compared on published state, so a pass
 *     where nothing flipped adds no work.
 * Bootstrap runs first and short-circuits the rest: an empty public_token_summary means every
 * registry token needs a row, so the other sources would be wasted round trips.
 */
async function deriveRefreshSet(
  db: D1Database,
  dirtyTokenIds: ReadonlySet<number>,
  cursorBlock: number,
  ledgerLagging: boolean
): Promise<{ refreshSet: Set<number>; bootstrap: boolean }> {
  const refreshSet = new Set<number>(dirtyTokenIds);

  // Bootstrap first: if it fires, the other sources are moot (their union with "every token" is every token).
  const countRow = await db.prepare('SELECT COUNT(*) AS n FROM public_token_summary').first<{ n: number }>();
  const bootstrap = (countRow?.n ?? 0) === 0;
  if (bootstrap) return { refreshSet, bootstrap };

  // boundaryExitTokens (round trip: site_snapshot's own as_of_block, to find lastBucket).
  const siteRow = await db.prepare('SELECT as_of_block, as_of_time FROM public_site_snapshot WHERE id = 1').first<{ as_of_block: number; as_of_time: string }>();
  if (siteRow) {
    const lastBucket = Math.floor(siteRow.as_of_block / BUCKET_BLOCKS);
    const currentBucket = Math.floor(cursorBlock / BUCKET_BLOCKS);
    if (currentBucket > lastBucket) {
      const ranges: [number, number][] = [];
      const exit24: [number, number] = [lastBucket - 23, currentBucket - 24];
      if (exit24[0] <= exit24[1]) ranges.push(exit24);
      const exit168: [number, number] = [lastBucket - 167, currentBucket - 168];
      if (exit168[0] <= exit168[1]) ranges.push(exit168);
      if (ranges.length > 0) {
        // One round trip whether one or both ranges are non-empty; idx_buckets_bucket serves it.
        const clause = ranges.map(() => '(bucket BETWEEN ? AND ?)').join(' OR ');
        const binds = ranges.flat();
        const rows =
          (
            await db
              .prepare(`SELECT DISTINCT token_id FROM events_buckets WHERE ${clause}`)
              .bind(...binds)
              .all<{ token_id: number }>()
          ).results ?? [];
        for (const r of rows) refreshSet.add(r.token_id);
      }
    }
  }

  // snapshottedTokens (round trip): quiet tokens still get a new snapshot every hour; without this
  // source their summary would keep its first reading. tokens.last_snapshot_ts is written by
  // takeSnapshots alone.
  if (siteRow) {
    const snappedRows =
      (
        await db
          .prepare('SELECT id FROM tokens WHERE last_snapshot_ts > ?')
          .bind(siteRow.as_of_time)
          .all<{ id: number }>()
      ).results ?? [];
    for (const r of snappedRows) refreshSet.add(r.id);
  }

  // openIncidentTokens (round trip).
  const openRows =
    (
      await db.prepare('SELECT DISTINCT token_id FROM integrity_incidents WHERE resolved = 0 AND token_id IS NOT NULL').all<{ token_id: number }>()
    ).results ?? [];
  for (const r of openRows) refreshSet.add(r.token_id);

  // coverageFlipTokens (round trip).
  const staleCoverage = ledgerLagging ? 'complete' : 'partial';
  const coverageRows =
    (
      await db
        .prepare('SELECT token_id FROM public_token_summary WHERE ledger_coverage_24h = ?1 OR ledger_coverage_7d = ?1')
        .bind(staleCoverage)
        .all<{ token_id: number }>()
    ).results ?? [];
  for (const r of coverageRows) refreshSet.add(r.token_id);

  // flaggedInSummary (round trip).
  const flaggedRows = (await db.prepare(`SELECT token_id FROM public_token_summary WHERE flags != '[]'`).all<{ token_id: number }>()).results ?? [];
  for (const r of flaggedRows) refreshSet.add(r.token_id);

  return { refreshSet, bootstrap };
}

/**
 * Phase 1: recomputes every `events_buckets` (token_id, bucket) pair touched by this pass's bounded
 * slice of ingest_dirty, absolutely from `events`, batch-first (one aggregate read + one `db.batch`
 * UPSERT, no per-token or per-dirty-row round trips).
 *
 * Phase 2: refreshes public_token_summary for deriveRefreshSet's set and rebuilds
 * public_site_snapshot's single row from every token's summary. Both phases share the one final
 * `db.batch` at the bottom of this function.
 */
export async function materializeTick(
  db: D1Database,
  nowIso: string,
  cursorBlock: number,
  chainHeadBlock: number | null
): Promise<MaterializeResult> {
  // Coverage is judged against the chain head, never the cursor alone (see PARTIAL_SLACK_BLOCKS).
  // A tick that could not learn the head passes null, treated as "ledger lagging": readers get
  // 'partial' rather than 'complete' about a ledger nobody could compare to the chain.
  const headBlock = chainHeadBlock === null ? null : Math.max(chainHeadBlock, cursorBlock);
  const ledgerLagging = headBlock === null || headBlock - cursorBlock > PARTIAL_SLACK_BLOCKS;

  // Phase 1: events_buckets

  // 1. watermark (round-trip 1), same shape as index.ts's 'detectors' consumer.
  const wmRow = await db.prepare('SELECT last_id FROM dirty_watermarks WHERE consumer = ?').bind(MATERIALIZER_CONSUMER).first<{ last_id: number }>();
  const watermark = wmRow?.last_id ?? 0;

  // 2. the queue, bounded (round-trip 2), same shape as index.ts's dirty read.
  const dirtyRows =
    (
      await db
        .prepare('SELECT id, token_id, from_block, to_block FROM ingest_dirty WHERE id > ? ORDER BY id ASC LIMIT ?')
        .bind(watermark, MAX_DIRTY_ROWS_PER_PASS)
        .all<{ id: number; token_id: number; from_block: number; to_block: number }>()
    ).results ?? [];

  // No early return: phase 2 can have work (boundary decay, incident self-heal, bootstrap) with zero
  // new dirty rows. `maxIdRead` degrades to `watermark` when there are none, so read #5 still sees
  // the whole unprocessed tail.
  const maxIdRead = dirtyRows.length > 0 ? dirtyRows[dirtyRows.length - 1].id : watermark;

  // 3. the (token_id, bucket) pairs touched by this pass's dirty ranges: the recompute target even if
  // no `events` remain for a pair (step 4 UPSERTs a zeroed row, so a recompute can empty a bucket,
  // e.g. after upstream reclassification). Also collects the min/max bucket and distinct token_ids,
  // to build one bounded aggregate `events` read.
  const touched = new Set<string>();
  const dirtyTokenIds = new Set<number>();
  let minBucket = Infinity;
  let maxBucket = -Infinity;
  for (const row of dirtyRows) {
    dirtyTokenIds.add(row.token_id);
    const fromBucket = Math.floor(row.from_block / BUCKET_BLOCKS);
    const toBucket = Math.floor(row.to_block / BUCKET_BLOCKS);
    for (let b = fromBucket; b <= toBucket; b++) {
      touched.add(`${row.token_id}:${b}`);
      if (b < minBucket) minBucket = b;
      if (b > maxBucket) maxBucket = b;
    }
  }

  // One aggregate `events` read (round-trip 3), chunked at D1_IN_CLAUSE_BATCH - 2 because minBlock and
  // maxBlockExclusive ride beside the IN-list. In practice 1-2 chunks (MAX_DIRTY_ROWS_PER_PASS=200
  // dirty rows bring at most 200 distinct tokens). Reads a bounded superset (this pass's min..max
  // bucket range), filtered to the exact `touched` pairs in code via groupEventsIntoBuckets.
  const eventRows: { token_id: number; block: number; kind: string; value: string }[] = [];
  if (dirtyRows.length > 0) {
    const minBlock = minBucket * BUCKET_BLOCKS;
    const maxBlockExclusive = (maxBucket + 1) * BUCKET_BLOCKS;
    for (const idsChunk of chunkArray([...dirtyTokenIds], D1_IN_CLAUSE_BATCH - 2)) {
      const placeholders = idsChunk.map(() => '?').join(',');
      const rows =
        (
          await db
            .prepare(`SELECT token_id, block, kind, value FROM events WHERE token_id IN (${placeholders}) AND block >= ? AND block < ?`)
            .bind(...idsChunk, minBlock, maxBlockExclusive)
            .all<{ token_id: number; block: number; kind: string; value: string }>()
        ).results ?? [];
      eventRows.push(...rows);
    }
  }

  // 4. group, then keep only the touched pairs, including pairs with no events left (emptyAgg).
  // `freshBucketAggByKey` holds the same per-pair aggregates for phase 2's activity-window read:
  // that read sees the pre-pass `events_buckets` (the UPSERTs above are unexecuted until the shared
  // batch), so phase 2 overrides touched pairs from this map instead of the DB. No extra D1 cost.
  const grouped = groupEventsIntoBuckets(eventRows);
  const freshBucketAggByKey = new Map<string, BucketAgg>();
  const bucketStatements: D1PreparedStatement[] = [];
  for (const key of touched) {
    const sep = key.indexOf(':');
    const tokenId = Number(key.slice(0, sep));
    const bucket = Number(key.slice(sep + 1));
    const agg = grouped.get(key) ?? emptyAgg(tokenId, bucket);
    freshBucketAggByKey.set(key, agg);
    bucketStatements.push(bucketUpsertStatement(db, agg, nowIso));
  }

  // Phase 2: public_token_summary + public_site_snapshot

  const { refreshSet, bootstrap } = await deriveRefreshSet(db, dirtyTokenIds, cursorBlock, ledgerLagging);

  // read #6: Identity (round trip, every pass, ~194 rows). Also the bootstrap token-id source. It must
  // fold into `refreshSet` before the no-op guard below: on a bootstrap pass with no other reason,
  // `refreshSet` is still empty until this read adds every registry token.
  const tokenRows = (await db.prepare('SELECT id, ticker, address FROM tokens').all<{ id: number; ticker: string; address: string }>()).results ?? [];
  const identityByToken = new Map<number, { ticker: string; address: string }>();
  for (const t of tokenRows) identityByToken.set(t.id, { ticker: t.ticker, address: t.address });
  if (bootstrap) for (const t of tokenRows) refreshSet.add(t.id);

  // Idempotence: a pass with nothing for either phase to do returns without a batch (the no-op shape
  // the idempotence test pins). `refreshSet` is a superset of `dirtyTokenIds`, so non-empty `touched`
  // implies non-empty `refreshSet`, but not the converse; hence both are checked.
  if (refreshSet.size === 0 && touched.size === 0) {
    return { bucketsTouched: 0, summariesRefreshed: 0, siteSnapshotWritten: false, maxIdRead: watermark };
  }

  const summaryStatements: D1PreparedStatement[] = [];
  let siteSnapshotStatement: D1PreparedStatement | null = null;
  let siteDailyStatement: D1PreparedStatement | null = null;
  let controlWrites: D1PreparedStatement[] = [];
  let summariesRefreshed = 0;

  if (refreshSet.size > 0) {
    const refreshIds = [...refreshSet];

    // read #1: last snapshot per token, one db.batch of per-token point reads (idx_snap_token_block
    // makes each an O(log n) seek). Not `GROUP BY MAX`: that defeats SQLite's ungrouped min/max index
    // optimization and degrades to a full scan (see schema.sql's idx_snap_token_ts). The pass therefore
    // issues two `db.batch()` calls (this one plus the final write batch); N `.first()` calls cost one
    // round trip each (192 for a bootstrap pass).
    // `ORDER BY block DESC, id DESC` matches the detector path's latest-snapshot read (index.ts, runTick
    // step 6). Two rows at the same block (a forced `is_baseline=1` row beside an ordinary one after a
    // rebaseline) would otherwise return whichever the index walk reached first, so summary values could
    // flip between ticks and disagree with the detectors; higher id = written later.
    const snapResults = await db.batch<LatestSnapshot>(
      refreshIds.map((id) =>
        db
          .prepare('SELECT block, ts, total_supply, treasury_balance, ui_multiplier, price_answer, price_decimals, price_updated_at, price_paused FROM balance_snapshots WHERE token_id = ? ORDER BY block DESC, id DESC LIMIT 1')
          .bind(id)
      )
    );
    const latestSnapByToken = new Map<number, LatestSnapshot>();
    refreshIds.forEach((id, i) => {
      const row = snapResults[i]?.results?.[0];
      if (row) latestSnapByToken.set(id, row);
    });

    // read #1b: supply 7 / 30 days ago, one statement per refreshed token (two scalar subqueries, each a
    // point read via idx_snap_token_ts) in one db.batch. NULL when no snapshot is that old.
    const DAY_MS = 86_400_000;
    const sevenAgo = new Date(Date.parse(nowIso) - 7 * DAY_MS).toISOString();
    const thirtyAgo = new Date(Date.parse(nowIso) - 30 * DAY_MS).toISOString();
    const pastSql = `SELECT
      (SELECT total_supply FROM balance_snapshots WHERE token_id = ?1 AND ts <= ?2 ORDER BY ts DESC, id DESC LIMIT 1) AS d7,
      (SELECT total_supply FROM balance_snapshots WHERE token_id = ?1 AND ts <= ?3 ORDER BY ts DESC, id DESC LIMIT 1) AS d30`;
    const pastResults = await db.batch<{ d7: string | null; d30: string | null }>(
      refreshIds.map((id) => db.prepare(pastSql).bind(id, sevenAgo, thirtyAgo))
    );
    const supplyAgoByToken = new Map<number, { d7: string | null; d30: string | null }>();
    refreshIds.forEach((id, i) => {
      supplyAgoByToken.set(id, {
        d7: pastResults[i]?.results?.[0]?.d7 ?? null,
        d30: pastResults[i]?.results?.[0]?.d30 ?? null,
      });
    });

    // read #2: activity windows, chunked at D1_IN_CLAUSE_BATCH - 1 (the bucket floor is the extra bound
    // param). events_24h/7d are counts, never amounts. Pairs phase 1 touched this pass are skipped from
    // the DB result and taken from `freshBucketAggByKey`: the DB still holds their pre-pass values
    // because phase 1's UPSERTs commit only in the shared batch.
    const currentBucket = Math.floor(cursorBlock / BUCKET_BLOCKS);
    interface Activity { events24: number; events7d: number; issues24: number; redeems24: number; issues7d: number; redeems7d: number; net24: bigint; net7d: bigint }
    const emptyActivity = (): Activity => ({ events24: 0, events7d: 0, issues24: 0, redeems24: 0, issues7d: 0, redeems7d: 0, net24: 0n, net7d: 0n });
    const activityByToken = new Map<number, Activity>();
    // Net supply is mint minus burn only: supply moves by those two, so adding issue/redeem amounts
    // would double count a mint followed by its issue.
    const addActivity = (
      tokenId: number,
      bucket: number,
      b: { mint_count: number; burn_count: number; issue_count: number; redeem_count: number; mint_amount: bigint; burn_amount: bigint }
    ) => {
      const a = activityByToken.get(tokenId) ?? emptyActivity();
      const total = b.mint_count + b.burn_count + b.issue_count + b.redeem_count;
      const net = b.mint_amount - b.burn_amount;
      a.events7d += total;
      a.issues7d += b.issue_count;
      a.redeems7d += b.redeem_count;
      a.net7d += net;
      if (bucket > currentBucket - 24) {
        a.events24 += total;
        a.issues24 += b.issue_count;
        a.redeems24 += b.redeem_count;
        a.net24 += net;
      }
      activityByToken.set(tokenId, a);
    };
    for (const idsChunk of chunkArray(refreshIds, D1_IN_CLAUSE_BATCH - 1)) {
      const placeholders = idsChunk.map(() => '?').join(',');
      const rows =
        (
          await db
            .prepare(
              `SELECT token_id, bucket, mint_count, mint_amount, burn_count, burn_amount, issue_count, redeem_count FROM events_buckets
                 WHERE token_id IN (${placeholders}) AND bucket > ?`
            )
            .bind(...idsChunk, currentBucket - 168)
            .all<{ token_id: number; bucket: number; mint_count: number; mint_amount: string; burn_count: number; burn_amount: string; issue_count: number; redeem_count: number }>()
        ).results ?? [];
      for (const r of rows) {
        if (touched.has(`${r.token_id}:${r.bucket}`)) continue; // superseded below by the fresh in-memory value
        addActivity(r.token_id, r.bucket, { ...r, mint_amount: BigInt(r.mint_amount), burn_amount: BigInt(r.burn_amount) });
      }
    }
    // Fresh, same-pass buckets — only the ones within the 7d window and belonging to a refreshed token.
    for (const agg of freshBucketAggByKey.values()) {
      if (!refreshSet.has(agg.token_id) || agg.bucket <= currentBucket - 168) continue;
      addActivity(agg.token_id, agg.bucket, agg);
    }

    // read #3: open incidents scoped to refreshSet (chunked at the full D1_IN_CLAUSE_BATCH: `resolved = 0`
    // is a literal in the SQL, so the IN-list is the only bound param) -> distinct types per token, sorted.
    const flagTypesByToken = new Map<number, Set<string>>();
    for (const idsChunk of chunkArray(refreshIds, D1_IN_CLAUSE_BATCH)) {
      const placeholders = idsChunk.map(() => '?').join(',');
      const rows =
        (
          await db
            .prepare(`SELECT token_id, type FROM integrity_incidents WHERE resolved = 0 AND token_id IN (${placeholders})`)
            .bind(...idsChunk)
            .all<{ token_id: number; type: string }>()
        ).results ?? [];
      for (const r of rows) {
        const set = flagTypesByToken.get(r.token_id) ?? new Set<string>();
        set.add(r.type);
        flagTypesByToken.set(r.token_id, set);
      }
    }

    // read #4 — gaps (chain-wide, no token_id column on this table — applies uniformly to every
    // token in refreshSet, computed once rather than per token).
    const gapRows = (await db.prepare('SELECT from_block, to_block FROM gaps WHERE resolved = 0').all<{ from_block: number; to_block: number }>()).results ?? [];
    const overlapsWindow = (windowBlocks: number): boolean => {
      const from = cursorBlock - windowBlocks;
      return gapRows.some((g) => g.from_block <= cursorBlock && g.to_block >= from);
    };
    const gapOverlaps24h = overlapsWindow(WINDOW_24H_BLOCKS);
    const gapOverlaps7d = overlapsWindow(WINDOW_7D_BLOCKS);

    // read #5 — the unprocessed queue tail: rows past THIS pass's own maxIdRead (a deep backlog
    // beyond MAX_DIRTY_ROWS_PER_PASS caps how current a token's ledger_as_of_block can claim to be).
    const unprocessedRows =
      (
        await db
          .prepare('SELECT token_id, MIN(from_block) AS f FROM ingest_dirty WHERE id > ? GROUP BY token_id')
          .bind(maxIdRead)
          .all<{ token_id: number; f: number }>()
      ).results ?? [];
    const unprocessedFromByToken = new Map<number, number>();
    for (const r of unprocessedRows) unprocessedFromByToken.set(r.token_id, r.f);

    // read #7: last global event block -> site snapshot's `last_event_block`. MAX(block), not the row with
    // MAX(id): `events.id` is insertion order, which diverges from block order once historical rows are
    // inserted out of band (backfill-token-history.ts), and `last_event_age_s` is built on this value.
    const lastEventRow = await db.prepare('SELECT MAX(block) AS block FROM events').first<{ block: number | null }>();
    const lastEventBlock = lastEventRow?.block ?? null;

    const computedByToken = new Map<number, SummaryRow>();
    for (const tokenId of refreshIds) {
      const identity = identityByToken.get(tokenId);
      if (!identity) continue; // defensive: a refreshSet id not in `tokens` shouldn't happen (FK-backed)
      const snap = latestSnapByToken.get(tokenId) ?? null;
      const unprocessedFrom = unprocessedFromByToken.get(tokenId);
      const ledgerAsOfBlock = Math.max(0, Math.min(cursorBlock, unprocessedFrom !== undefined ? unprocessedFrom - 1 : cursorBlock));
      const coverage = (gapOverlap: boolean): LedgerCoverage => {
        if (gapOverlap) return 'gap';
        if (headBlock === null || headBlock - ledgerAsOfBlock > PARTIAL_SLACK_BLOCKS) return 'partial';
        return 'complete';
      };
      const activity = activityByToken.get(tokenId) ?? emptyActivity();
      const supplyAgo = supplyAgoByToken.get(tokenId);
      const flagTypes = flagTypesByToken.get(tokenId);
      const flags = flagTypes && flagTypes.size > 0 ? JSON.stringify([...flagTypes].sort()) : '[]';

      computedByToken.set(tokenId, {
        token_id: tokenId,
        ticker: identity.ticker,
        address: identity.address,
        state_as_of_block: snap?.block ?? null,
        state_as_of_time: snap?.ts ?? null,
        total_supply: snap?.total_supply ?? null,
        treasury_balance: snap?.treasury_balance ?? null,
        ui_multiplier: snap?.ui_multiplier ?? null,
        ledger_as_of_block: ledgerAsOfBlock,
        ledger_coverage_24h: coverage(gapOverlaps24h),
        ledger_coverage_7d: coverage(gapOverlaps7d),
        events_24h: activity.events24,
        events_7d: activity.events7d,
        price_answer: snap?.price_answer ?? null,
        price_decimals: snap?.price_decimals ?? null,
        price_updated_at: snap?.price_updated_at ?? null,
        price_paused: snap?.price_paused ?? null,
        supply_7d_ago: supplyAgo?.d7 ?? null,
        supply_30d_ago: supplyAgo?.d30 ?? null,
        issues_24h: activity.issues24,
        redeems_24h: activity.redeems24,
        net_supply_24h: activity.net24.toString(),
        issues_7d: activity.issues7d,
        redeems_7d: activity.redeems7d,
        net_supply_7d: activity.net7d.toString(),
        flags,
        updated_at: nowIso,
      });
    }
    summariesRefreshed = computedByToken.size;

    for (const row of computedByToken.values()) {
      summaryStatements.push(
        db
          .prepare(
            `INSERT INTO public_token_summary (token_id, ticker, address, state_as_of_block, state_as_of_time,
               total_supply, treasury_balance, ui_multiplier, ledger_as_of_block, ledger_coverage_24h,
               ledger_coverage_7d, events_24h, events_7d, price_answer, price_decimals, price_updated_at,
               price_paused, supply_7d_ago, supply_30d_ago, issues_24h, redeems_24h, net_supply_24h,
               issues_7d, redeems_7d, net_supply_7d, flags, updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(token_id) DO UPDATE SET ticker=excluded.ticker, address=excluded.address,
               state_as_of_block=excluded.state_as_of_block, state_as_of_time=excluded.state_as_of_time,
               total_supply=excluded.total_supply, treasury_balance=excluded.treasury_balance,
               ui_multiplier=excluded.ui_multiplier, ledger_as_of_block=excluded.ledger_as_of_block,
               ledger_coverage_24h=excluded.ledger_coverage_24h, ledger_coverage_7d=excluded.ledger_coverage_7d,
               events_24h=excluded.events_24h, events_7d=excluded.events_7d,
               price_answer=excluded.price_answer, price_decimals=excluded.price_decimals,
               price_updated_at=excluded.price_updated_at, price_paused=excluded.price_paused,
               supply_7d_ago=excluded.supply_7d_ago, supply_30d_ago=excluded.supply_30d_ago,
               issues_24h=excluded.issues_24h, redeems_24h=excluded.redeems_24h,
               net_supply_24h=excluded.net_supply_24h, issues_7d=excluded.issues_7d,
               redeems_7d=excluded.redeems_7d, net_supply_7d=excluded.net_supply_7d,
               flags=excluded.flags, updated_at=excluded.updated_at`
          )
          .bind(
            row.token_id,
            row.ticker,
            row.address,
            row.state_as_of_block,
            row.state_as_of_time,
            row.total_supply,
            row.treasury_balance,
            row.ui_multiplier,
            row.ledger_as_of_block,
            row.ledger_coverage_24h,
            row.ledger_coverage_7d,
            row.events_24h,
            row.events_7d,
            row.price_answer,
            row.price_decimals,
            row.price_updated_at,
            row.price_paused,
            row.supply_7d_ago,
            row.supply_30d_ago,
            row.issues_24h,
            row.redeems_24h,
            row.net_supply_24h,
            row.issues_7d,
            row.redeems_7d,
            row.net_supply_7d,
            row.flags,
            row.updated_at
          )
      );
    }

    // Site snapshot: merge this pass's fresh rows over the existing ones. Bootstrap skips the read:
    // existing is known to be empty (deriveRefreshSet's COUNT(*)).
    const existingRows: SummaryRow[] = bootstrap
      ? []
      : ((await db.prepare('SELECT * FROM public_token_summary').all<SummaryRow>()).results ?? []);
    const mergedByToken = new Map<number, SummaryRow>();
    for (const r of existingRows) mergedByToken.set(r.token_id, r);
    for (const [id, row] of computedByToken) mergedByToken.set(id, row);

    // read #8 — the hourly full-history check (history-proof.ts): one small row per snapshotted
    // token. Copied into the site JSON as published state, never recomputed here. A token whose
    // history backfill has not finished (history-backfill.ts: queued, loaded or verifying) and whose
    // proof does not match yet is still loading its history: its gap is the history not loaded yet,
    // so it counts as loading, not as a mismatch. The proof row itself is left as computed.
    const proofRows =
      (
        await db
          .prepare(
            `SELECT p.token_id, p.snap_block, p.status, p.diff, p.checked_at,
                    (h.state IN ('queued', 'loaded', 'verifying') AND p.status <> 'match') AS loading
             FROM token_history_proof p LEFT JOIN history_backfill h ON h.token_id = p.token_id`
          )
          .all<{ token_id: number; snap_block: number; status: 'match' | 'mismatch' | 'ledger-behind'; diff: string | null; checked_at: string; loading: number | null }>()
      ).results ?? [];
    const proofByToken = new Map(proofRows.map((p) => [p.token_id, p]));
    // checked_at is the newest check (the live status and index pages read it). Each token is
    // compared at its own snapshot block, so the overview's proof stamp reads the oldest check and
    // the span of blocks instead: one block and the newest time would claim more than was compared.
    const history = {
      total: proofRows.length,
      match: 0,
      mismatch: 0,
      ledger_behind: 0,
      loading: 0,
      checked_at: null as string | null,
      oldest_checked_at: null as string | null,
      oldest_snap_block: null as number | null,
      newest_snap_block: null as number | null,
    };
    for (const p of proofRows) {
      if (p.status === 'match') history.match += 1;
      else if (p.loading) history.loading += 1;
      else if (p.status === 'mismatch') history.mismatch += 1;
      else history.ledger_behind += 1;
      if (history.checked_at === null || p.checked_at > history.checked_at) history.checked_at = p.checked_at;
      if (history.oldest_checked_at === null || p.checked_at < history.oldest_checked_at) history.oldest_checked_at = p.checked_at;
      // A ledger-behind row compared nothing: its snapshot can sit above the watermark.
      if (p.status === 'ledger-behind') continue;
      if (history.oldest_snap_block === null || p.snap_block < history.oldest_snap_block) history.oldest_snap_block = p.snap_block;
      if (history.newest_snap_block === null || p.snap_block > history.newest_snap_block) history.newest_snap_block = p.snap_block;
    }

    const figuresByToken = new Map<number, ReturnType<typeof tokenFigures>>();
    for (const r of mergedByToken.values()) {
      figuresByToken.set(
        r.token_id,
        tokenFigures({
          ticker: r.ticker,
          total_supply: r.total_supply,
          decimals: DECIMALS_BY_ADDRESS.get(r.address) ?? 18,
          price_answer: r.price_answer,
          price_decimals: r.price_decimals,
          price_updated_at: r.price_updated_at,
          price_paused: r.price_paused,
          supply_7d_ago: r.supply_7d_ago,
          supply_30d_ago: r.supply_30d_ago,
        })
      );
    }
    const aggregates = siteAggregates([...figuresByToken.values()]);

    const tokensJson = [...mergedByToken.values()].map((r) => ({
      token_id: r.token_id,
      ticker: r.ticker,
      address: r.address,
      state_as_of_block: r.state_as_of_block,
      state_as_of_time: r.state_as_of_time,
      total_supply: r.total_supply,
      treasury_balance: r.treasury_balance,
      ui_multiplier: r.ui_multiplier,
      ledger_as_of_block: r.ledger_as_of_block,
      ledger_coverage_24h: r.ledger_coverage_24h,
      ledger_coverage_7d: r.ledger_coverage_7d,
      events_24h: r.events_24h,
      events_7d: r.events_7d,
      flags: JSON.parse(r.flags) as string[],
      figures: figuresByToken.get(r.token_id),
      activity: {
        issues_24h: r.issues_24h, redeems_24h: r.redeems_24h, net_supply_24h: r.net_supply_24h,
        issues_7d: r.issues_7d, redeems_7d: r.redeems_7d, net_supply_7d: r.net_supply_7d,
      },
      history: (() => {
        const p = proofByToken.get(r.token_id);
        // snap_block: the block this token was compared at, so a page can stamp the check with its own block.
        // loading appears only while it is true, so a token with its history in reads exactly as before.
        return p
          ? { status: p.status, diff: p.diff, checked_at: p.checked_at, snap_block: p.snap_block, ...(p.loading ? { loading: true } : {}) }
          : null;
      })(),
    }));

    // Robinhood's record of use. A failure leaves it out (null), never the snapshot; its writes join
    // the shared final batch.
    let control: Awaited<ReturnType<typeof readControlRecord>>['record'] = null;
    try {
      const read = await readControlRecord(db, nowIso, cursorBlock);
      control = read.record;
      controlWrites = read.writes;
    } catch (e) {
      console.error('readControlRecord failed', e);
    }

    const siteJson = JSON.stringify({
      as_of_time: nowIso,
      as_of_block: cursorBlock,
      last_event_block: lastEventBlock,
      tokens: tokensJson,
      aggregates,
      sentence: supplySentence(aggregates, 'Over the last 7 days'),
      history,
      control,
    });

    siteSnapshotStatement = db
      .prepare(
        `INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET json=excluded.json, as_of_time=excluded.as_of_time, as_of_block=excluded.as_of_block`
      )
      .bind(siteJson, nowIso, cursorBlock);

    siteDailyStatement = db
      .prepare(
        `INSERT INTO public_site_daily (day, total_usd, priced_tokens, measured_7d, grew_7d, shrank_7d, flat_7d, as_of_time, as_of_block)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(day) DO UPDATE SET total_usd=excluded.total_usd, priced_tokens=excluded.priced_tokens,
             measured_7d=excluded.measured_7d, grew_7d=excluded.grew_7d, shrank_7d=excluded.shrank_7d,
             flat_7d=excluded.flat_7d, as_of_time=excluded.as_of_time, as_of_block=excluded.as_of_block`
      )
      .bind(nowIso.slice(0, 10), aggregates.total_usd, aggregates.priced_tokens, aggregates.measured_7d,
        aggregates.grew_7d, aggregates.shrank_7d, aggregates.flat_7d, nowIso, cursorBlock);
  }

  // 5. One db.batch shared by both phases: touched-pair UPSERTs, summary UPSERTs, the site snapshot
  // (if any) and the watermark advance. Same advance shape as index.ts's 'detectors' consumer:
  // unconditional to this pass's max id read, guarded by
  // `WHERE excluded.last_id > dirty_watermarks.last_id` so a stray out-of-order call cannot regress it.
  const watermarkStatement = db
    .prepare(
      `INSERT INTO dirty_watermarks (consumer, last_id) VALUES (?, ?)
         ON CONFLICT(consumer) DO UPDATE SET last_id = excluded.last_id WHERE excluded.last_id > dirty_watermarks.last_id`
    )
    .bind(MATERIALIZER_CONSUMER, maxIdRead);

  const writeStatements = [...bucketStatements, ...summaryStatements];
  if (siteSnapshotStatement) writeStatements.push(siteSnapshotStatement);
  if (siteDailyStatement) writeStatements.push(siteDailyStatement);
  writeStatements.push(...controlWrites);
  await db.batch([...writeStatements, watermarkStatement]);

  return {
    bucketsTouched: touched.size,
    summariesRefreshed,
    siteSnapshotWritten: siteSnapshotStatement !== null,
    maxIdRead,
  };
}
