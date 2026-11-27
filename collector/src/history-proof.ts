/**
 * The permanent full-history proof. About once an hour, for every token with a balance snapshot,
 * everything minted minus everything burned since deployment, up to and including the snapshot's
 * block, is compared with that snapshot's total_supply.
 *
 * Whole buckets below the bucket holding the snapshot block come from events_buckets; the rest of
 * that bucket, through the snapshot block, comes from events. Amounts are bigint TEXT and exceed 64
 * bits, so every sum is a JS BigInt, never SQL SUM().
 *
 * The statement count is fixed, whatever the token count: one gate read, one token read, one
 * events_buckets scan, one pinned events read, the upserts chunked under D1's 100-parameter cap
 * (ceil(tokens / 14)), and two day-bookkeeping inserts. Once per UTC day the same pass also
 * rebuilds every token's daily series: four more reads, then one batch of multi-row upserts
 * (SERIES_ROWS_PER_STATEMENT rows per statement, fewer past SERIES_STATEMENT_MAX_BYTES), the site
 * row last. The rebuild only runs on a pass the hourly gate lets through, so a failing rebuild is
 * retried hourly, not every tick. The caller (index.ts, step 6b) isolates failures: a throw is
 * noted on the tick and retried next tick.
 *
 * Each token is reconciled at its newest balance_snapshots row at or below ledger_as_of_block, the
 * materializer's per-token watermark: buckets are complete only up to it. The newest snapshot is
 * usually taken in the same tick and sits above the watermark, so comparing at it would never
 * reconcile. A token with no snapshot at or below its watermark is 'ledger-behind', never a mismatch.
 */
import { BUCKET_BLOCKS } from './materialize.js';
import { HOURLY_STALE_MS } from './snapshots.js';
import { buildSiteSeries, buildTokenSeries, dailyPoints, type DayBoundary, type TokenDayRow } from './token-series.js';

export type HistoryStatus = 'match' | 'mismatch' | 'ledger-behind';

export interface ProofInput {
  token_id: number;
  /** The snapshot compared with: the newest at or below the watermark, else the newest overall. */
  snap_block: number;
  total_supply: string;
  ledger_as_of_block: number;
  /** False when the token has no snapshot at or below ledger_as_of_block: nothing is compared. */
  covered: boolean;
}

export interface BucketNetRow {
  token_id: number;
  bucket: number;
  mint_amount: string;
  burn_amount: string;
}

export interface MintBurnEvent {
  token_id: number;
  block: number;
  kind: string;
  value: string;
}

export interface ProofRow {
  token_id: number;
  snap_block: number;
  net: string | null;
  total_supply: string;
  diff: string | null;
  status: HistoryStatus;
}

function groupByToken<T extends { token_id: number }>(rows: readonly T[]): Map<number, T[]> {
  const out = new Map<number, T[]>();
  for (const r of rows) {
    const list = out.get(r.token_id);
    if (list) list.push(r);
    else out.set(r.token_id, [r]);
  }
  return out;
}

/** Pure: the reconciliation for every token, from rows already read. */
export function reconcileHistory(
  tokens: readonly ProofInput[],
  buckets: readonly BucketNetRow[],
  events: readonly MintBurnEvent[]
): ProofRow[] {
  const bucketsByToken = groupByToken(buckets);
  const eventsByToken = groupByToken(events);
  return tokens.map((t) => {
    if (!t.covered || t.ledger_as_of_block < t.snap_block) {
      return { token_id: t.token_id, snap_block: t.snap_block, net: null, total_supply: t.total_supply, diff: null, status: 'ledger-behind' };
    }
    const edge = Math.floor(t.snap_block / BUCKET_BLOCKS);
    const edgeStart = edge * BUCKET_BLOCKS;
    let net = 0n;
    for (const b of bucketsByToken.get(t.token_id) ?? []) {
      if (b.bucket < edge) net += BigInt(b.mint_amount) - BigInt(b.burn_amount);
    }
    for (const e of eventsByToken.get(t.token_id) ?? []) {
      if (e.block < edgeStart || e.block > t.snap_block) continue;
      if (e.kind === 'mint') net += BigInt(e.value);
      else if (e.kind === 'burn') net -= BigInt(e.value);
    }
    const diff = net - BigInt(t.total_supply);
    return {
      token_id: t.token_id,
      snap_block: t.snap_block,
      net: net.toString(),
      total_supply: t.total_supply,
      diff: diff.toString(),
      status: diff === 0n ? 'match' : 'mismatch',
    };
  });
}

/** Seven bound columns per row, so 14 rows stay under D1's 100-parameter cap. */
export const PROOF_ROWS_PER_STATEMENT = 14;

function proofUpsertStatements(db: D1Database, rows: readonly ProofRow[], nowIso: string): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += PROOF_ROWS_PER_STATEMENT) {
    const chunk = rows.slice(i, i + PROOF_ROWS_PER_STATEMENT);
    out.push(
      db
        .prepare(
          `INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at)
           VALUES ${chunk.map(() => '(?,?,?,?,?,?,?)').join(',')}
           ON CONFLICT(token_id) DO UPDATE SET snap_block = excluded.snap_block, net = excluded.net,
             total_supply = excluded.total_supply, diff = excluded.diff, status = excluded.status,
             checked_at = excluded.checked_at`
        )
        .bind(...chunk.flatMap((r) => [r.token_id, r.snap_block, r.net, r.total_supply, r.diff, r.status, nowIso]))
    );
  }
  return out;
}

/**
 * Every bucket that moved supply. A bucket with no mints and no burns (only issue/redeem or
 * transfer activity) adds exactly 0 to the net, so skipping it keeps the sum exact and bounds the
 * scan by real supply-changing activity rather than by every bucket ever touched.
 */
export async function readSupplyChangingBuckets(db: D1Database): Promise<BucketNetRow[]> {
  return (
    (
      await db
        .prepare('SELECT token_id, bucket, mint_amount, burn_amount FROM events_buckets WHERE mint_count > 0 OR burn_count > 0')
        .all<BucketNetRow>()
    ).results ?? []
  );
}

/**
 * The mints and burns of each compared snapshot's partial bucket, bounded per token: from the first
 * block of the bucket holding that token's snapshot block through the snapshot block, so one token
 * with an old snapshot never widens the read for the others. The (token_id, snap_block) pairs are
 * bound as one JSON array, so the read uses exactly the blocks the token read chose, in one
 * statement whatever the token count. CROSS JOIN keeps the pairs as the outer loop and INDEXED BY
 * pins the (token_id, block) seek. EXPLAIN QUERY PLAN against schema.sql:
 *   SCAN j VIRTUAL TABLE INDEX 1:
 *   SEARCH e USING INDEX idx_events_token_block (token_id=? AND block>? AND block<?)
 * `%` binds tighter than `-`, so the lower bound is the bucket start.
 */
async function readPartialBucketEvents(db: D1Database, tokens: readonly ProofInput[]): Promise<MintBurnEvent[]> {
  const pairs = tokens.filter((t) => t.covered).map((t) => [t.token_id, t.snap_block]);
  return (
    (
      await db
        .prepare(
          `SELECT e.token_id, e.block, e.kind, e.value
           FROM json_each(?1) j CROSS JOIN events e INDEXED BY idx_events_token_block
             ON e.token_id = json_extract(j.value, '$[0]')
            AND e.block >= json_extract(j.value, '$[1]') - json_extract(j.value, '$[1]') % ?2
            AND e.block <= json_extract(j.value, '$[1]')
           WHERE e.kind IN ('mint', 'burn')`
        )
        .bind(JSON.stringify(pairs), BUCKET_BLOCKS)
        .all<MintBurnEvent>()
    ).results ?? []
  );
}

export type HistoryPassOutcome =
  | { ran: false }
  | { ran: true; match: number; mismatch: number; behind: number; seriesBuilt: number };

export function historyNote(o: Extract<HistoryPassOutcome, { ran: true }>): string {
  const base = `history proof: ${o.match} match, ${o.mismatch} mismatch, ${o.behind} ledger-behind`;
  return o.seriesBuilt > 0 ? `${base}; daily series rebuilt for ${o.seriesBuilt} tokens` : base;
}

/** Three bound columns per series row, so 33 rows stay under D1's 100-parameter cap. */
export const SERIES_ROWS_PER_STATEMENT = 33;
/** A series statement also stops growing once its bound JSON would pass this many bytes. */
export const SERIES_STATEMENT_MAX_BYTES = 400_000;

interface HistoryToken extends ProofInput {
  address: string;
  decimals: number;
}

/** Today's day boundary and per-token day facts, copied server-side from the summaries
 * snapshotted today: two statements whatever the token count. INSERT OR IGNORE keeps the first. */
function dayStatements(db: D1Database, today: string): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT OR IGNORE INTO chain_days (day, block)
         SELECT ?1, m FROM (SELECT MIN(state_as_of_block) AS m FROM public_token_summary
                            WHERE substr(state_as_of_time, 1, 10) = ?1)
         WHERE m IS NOT NULL`
      )
      .bind(today),
    db
      .prepare(
        `INSERT OR IGNORE INTO token_days (token_id, day, ui_multiplier, price_answer, price_decimals, price_paused)
         SELECT token_id, ?1, ui_multiplier, price_answer, price_decimals, price_paused
         FROM public_token_summary WHERE substr(state_as_of_time, 1, 10) = ?1`
      )
      .bind(today),
  ];
}

async function writeSeries(db: D1Database, today: string, tokens: readonly HistoryToken[], buckets: readonly BucketNetRow[]): Promise<number> {
  const days = (await db.prepare('SELECT day, block FROM chain_days ORDER BY day').all<DayBoundary>()).results ?? [];
  // Without today's boundary the series would be stamped built for a day it does not cover and
  // the daily gate would hold until tomorrow: stay due and let a later hourly pass retry.
  if (!days.some((d) => d.day === today)) return 0;
  const tokenDays =
    (
      await db
        .prepare('SELECT token_id, day, ui_multiplier, price_answer, price_decimals, price_paused FROM token_days ORDER BY token_id, day')
        .all<TokenDayRow>()
    ).results ?? [];
  const gaps = (await db.prepare('SELECT from_block, to_block FROM gaps WHERE resolved = 0').all<{ from_block: number; to_block: number }>()).results ?? [];
  const daily =
    (await db.prepare('SELECT day, total_usd, priced_tokens FROM public_site_daily ORDER BY day').all<{ day: string; total_usd: number; priced_tokens: number }>())
      .results ?? [];

  const bucketsByToken = groupByToken(buckets);
  const factsByToken = groupByToken(tokenDays);

  const built = tokens.map((t) => {
    const input = {
      token_id: t.token_id,
      decimals: t.decimals,
      builtDay: today,
      ledger_as_of_block: t.ledger_as_of_block,
      days,
      buckets: (bucketsByToken.get(t.token_id) ?? []).map((b) => ({ bucket: b.bucket, net: BigInt(b.mint_amount) - BigInt(b.burn_amount) })),
      tokenDays: factsByToken.get(t.token_id) ?? [],
      gaps,
    };
    const points = dailyPoints(input);
    return { address: t.address, points, series: buildTokenSeries(input, points) };
  });

  // Multi-row upserts: at most SERIES_ROWS_PER_STATEMENT rows and SERIES_STATEMENT_MAX_BYTES of
  // JSON each, so a handful of statements for every token.
  const encoder = new TextEncoder();
  const rows = built.map(({ series }) => {
    const json = JSON.stringify(series);
    return { token_id: series.token_id, json, bytes: encoder.encode(json).length };
  });
  const chunks: (typeof rows)[] = [];
  let bytes = 0;
  for (const r of rows) {
    const last = chunks[chunks.length - 1];
    if (!last || last.length >= SERIES_ROWS_PER_STATEMENT || bytes + r.bytes > SERIES_STATEMENT_MAX_BYTES) {
      chunks.push([r]);
      bytes = r.bytes;
    } else {
      last.push(r);
      bytes += r.bytes;
    }
  }
  const statements: D1PreparedStatement[] = chunks.map((chunk) =>
    db
      .prepare(
        `INSERT INTO public_token_series (token_id, json, built_day) VALUES ${chunk.map(() => '(?,?,?)').join(',')}
         ON CONFLICT(token_id) DO UPDATE SET json = excluded.json, built_day = excluded.built_day`
      )
      .bind(...chunk.flatMap((r) => [r.token_id, r.json, today]))
  );
  // Last, so public_site_series.built_day (the once-a-day gate) only advances after every token row.
  statements.push(
    db
      .prepare(
        `INSERT INTO public_site_series (id, json, built_day) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json, built_day = excluded.built_day`
      )
      .bind(JSON.stringify(buildSiteSeries(today, built, daily)), today)
  );
  await db.batch(statements);
  return built.length;
}

export async function runHistoryPass(db: D1Database, nowIso: string): Promise<HistoryPassOutcome> {
  const today = nowIso.slice(0, 10);
  const gate = await db
    .prepare(
      `SELECT (SELECT MAX(checked_at) FROM token_history_proof) AS last_checked,
              (SELECT built_day FROM public_site_series WHERE id = 1) AS series_day`
    )
    .first<{ last_checked: string | null; series_day: string | null }>();
  // The proof's own cadence gates the whole pass. The series rides on it: a series rebuild that
  // keeps failing is retried at most once per HOURLY_STALE_MS, never on every 10-minute tick.
  const proofDue = !gate?.last_checked || Date.parse(nowIso) - Date.parse(gate.last_checked) >= HOURLY_STALE_MS;
  if (!proofDue) return { ran: false };
  const seriesDue = (gate?.series_day ?? null) !== today;

  // One statement for every token: the correlated subquery is a covering seek of
  // idx_snap_token_block per summary row. EXPLAIN QUERY PLAN against schema.sql:
  //   SCAN ps
  //   SEARCH t USING INTEGER PRIMARY KEY (rowid=?)
  //   SEARCH s USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN
  //   CORRELATED SCALAR SUBQUERY 1
  //     SEARCH balance_snapshots USING COVERING INDEX idx_snap_token_block (token_id=? AND block<?)
  const tokenRows =
    (
      await db
        .prepare(
          `SELECT ps.token_id, ps.address, t.decimals, ps.ledger_as_of_block,
                  ps.state_as_of_block AS newest_block, ps.total_supply AS newest_supply,
                  s.block AS covered_block, s.total_supply AS covered_supply
           FROM public_token_summary ps JOIN tokens t ON t.id = ps.token_id
           LEFT JOIN balance_snapshots s ON s.id = (
             SELECT id FROM balance_snapshots
             WHERE token_id = ps.token_id AND block <= ps.ledger_as_of_block
             ORDER BY block DESC, id DESC LIMIT 1)
           WHERE ps.state_as_of_block IS NOT NULL AND ps.total_supply IS NOT NULL`
        )
        .all<{
          token_id: number;
          address: string;
          decimals: number;
          ledger_as_of_block: number;
          newest_block: number;
          newest_supply: string;
          covered_block: number | null;
          covered_supply: string | null;
        }>()
    ).results ?? [];
  if (tokenRows.length === 0) return { ran: false };
  const tokens: HistoryToken[] = tokenRows.map((r) => {
    const covered = r.covered_block !== null && r.covered_supply !== null;
    return {
      token_id: r.token_id,
      address: r.address,
      decimals: r.decimals,
      ledger_as_of_block: r.ledger_as_of_block,
      snap_block: covered ? (r.covered_block as number) : r.newest_block,
      total_supply: covered ? (r.covered_supply as string) : r.newest_supply,
      covered,
    };
  });

  const buckets = await readSupplyChangingBuckets(db);

  const events = await readPartialBucketEvents(db, tokens);

  const rows = reconcileHistory(tokens, buckets, events);
  await db.batch([...proofUpsertStatements(db, rows, nowIso), ...dayStatements(db, today)]);
  const seriesBuilt = seriesDue ? await writeSeries(db, today, tokens, buckets) : 0;
  return {
    ran: true,
    match: rows.filter((r) => r.status === 'match').length,
    mismatch: rows.filter((r) => r.status === 'mismatch').length,
    behind: rows.filter((r) => r.status === 'ledger-behind').length,
    seriesBuilt,
  };
}
