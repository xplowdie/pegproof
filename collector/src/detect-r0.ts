/**
 * R0: ledger-to-snapshot reconciliation, the product's core self-integrity invariant.
 *
 * Runs over a token's two most recent same-era snapshots (B1 earlier, B2 later) and checks that
 * the ledger of `events` between them explains what the snapshots recorded:
 *   (a) treasury balance delta (only when the token has known treasuries), and
 *   (b) total supply delta (always).
 * A mismatch is this collector's own data defect (missed/duplicated events, a pruned RPC window,
 * a reorg past anchor), not an emitter anomaly. A multiplier change between the snapshots does not
 * excuse a divergence: raw supply and balances are unscaled by it.
 *
 * `nowIso` comes from the caller (the scheduled event's `scheduledTime`), never `new Date()`, so a
 * tick is reproducible. `treasuries` comes from the registry-derived token metadata.
 *
 * Both deltas are re-derived from `events.from_addr` / `events.to_addr` against the treasury set
 * and the zero address, never from the `kind` column: `kind` is ingest.ts's classification of the
 * same addresses, so trusting it would make R0 circular.
 *
 * `cursorBlock`: reconciliation is only valid when the ledger fully covers (B1, B2]. A lagging
 * ingest cursor (e.g. sustained eth_getLogs 429s) leaves the ledger incomplete, and comparing it
 * against a snapshot that is ahead would raise a false r0a/r0b divergence. So if the cursor is
 * behind B2's block, `runR0` returns `'ledger-behind'` and writes nothing; the same pair is
 * re-evaluated once ingest catches up, so deferring loses no check.
 */
import { R0A_DIVERGENCE, R0B_DIVERGENCE } from './incident-types.js';

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

export interface SnapshotRow {
  block: number;
  treasury_balance: string | null;
  total_supply: string;
  ui_multiplier: string | null;
  is_baseline: number;
  /** 1 while the token has an unresolved `rebaseline` incident (same value on both rows). */
  rebase_open?: number | null;
}

/**
 * The token's era is being restarted: a `rebaseline` incident is open and its fresh baseline row
 * has not been written yet. Its latest pair is then two rows of the era that is ending, and
 * comparing them with today's treasury set would be wrong when the rebaseline came from a
 * registry change: the balances were read with the old set but the ledger delta would use the new
 * one, which raises a false r0a. The pair is never compared; the next fresh baseline closes the
 * incident and starts the new era.
 */
export function eraRestarting(rows: readonly SnapshotRow[]): boolean {
  return rows.some((r) => r.rebase_open === 1);
}

/** Correlated read of the flag above, by the token id column named `tokenIdSql`. */
const REBASE_OPEN_SQL = (tokenIdSql: string) =>
  `(SELECT 1 FROM integrity_incidents WHERE token_id = ${tokenIdSql} AND type = 'rebaseline' AND resolved = 0 LIMIT 1) AS rebase_open`;

export interface EventRow {
  from_addr: string;
  to_addr: string;
  value: string;
}

/**
 * R0's pair: the token's two most recent `balance_snapshots` rows (by pinned block, latest first),
 * read by `loadLatestRows` (or in bulk by `loadLatestSnapshotRows`), and `sameEraPair` below
 * confirms they belong to the same reconciliation era. `is_baseline` marks where an era starts
 * (initial baseline, or the forced re-baseline after a declared gap, see gaps.ts `rebaseline`); a
 * baseline row is a valid B1. A pair is invalid when the later row is a baseline: the era restarted
 * there, and pairing would reconcile across a declared discontinuity. Because the two most recent
 * rows are returned, no baseline can sit strictly between B1 and B2, so checking `latest.is_baseline`
 * covers that too.
 */
async function loadLatestRows(db: D1Database, tokenId: number): Promise<SnapshotRow[]> {
  return (
    (
      await db
        .prepare(
          `SELECT block, treasury_balance, total_supply, ui_multiplier, is_baseline, ${REBASE_OPEN_SQL('?')}
           FROM balance_snapshots WHERE token_id = ? ORDER BY block DESC, id DESC LIMIT 2`
        )
        .bind(tokenId, tokenId)
        .all<SnapshotRow>()
    ).results ?? []
  );
}

/** The era rule above, over a token's latest rows (most recent first, only the first 2 used). Shared
 * by R0 and R4 (detect-rules.ts), so both pair the same way whoever read the rows. */
export function sameEraPair<T extends { is_baseline: number }>(rows: readonly T[]): [T, T] | null {
  if (rows.length < 2) return null; // fewer than 2 snapshots exist at all yet

  const [b2, b1] = rows; // rows[0] = most recent = B2; rows[1] = second most recent = B1
  if (b2.is_baseline === 1) return null; // era just restarted at B2 — nothing in-era to pair it with

  return [b1, b2];
}

/** The SQL of R0's one window read, `events` in (B1, B2]. */
function windowEventsStatement(db: D1Database, tokenId: number, b1Block: number, b2Block: number): D1PreparedStatement {
  return db.prepare(`SELECT from_addr, to_addr, value FROM events WHERE token_id = ? AND block > ? AND block <= ?`).bind(tokenId, b1Block, b2Block);
}

/**
 * The latest two `balance_snapshots` rows of many tokens (most recent first, the same order and
 * columns as R0's own per-token read), in one statement per `LATEST_ROWS_BATCH` tokens. A token
 * with no snapshot maps to `[]`.
 *
 * The per-token `ORDER BY block DESC, id DESC LIMIT 2` read as a correlated subquery driven by the
 * token ids, not a `ROW_NUMBER() OVER (PARTITION BY token_id ...)` window: for each token the
 * subquery walks `idx_snap_token_block` and stops after two rows, while the window function reads
 * every snapshot each token has (hourly rows, thousands per token), and D1 bills rows read.
 * Measured in the local runtime with 100 tokens x 50 snapshots: 800 rows read vs 20,300 for the
 * window. (A `UNION ALL` of per-token subqueries would read the same, but D1 caps a compound
 * SELECT at 5 terms.) The order inside a token is re-applied in code (`block DESC, id DESC`),
 * since a join does not promise one.
 */
export const LATEST_ROWS_BATCH = 100;
export async function loadLatestSnapshotRows(db: D1Database, tokenIds: readonly number[]): Promise<Map<number, SnapshotRow[]>> {
  const out = new Map<number, (SnapshotRow & { id: number })[]>();
  for (const id of tokenIds) out.set(id, []);
  for (let i = 0; i < tokenIds.length; i += LATEST_ROWS_BATCH) {
    const ids = tokenIds.slice(i, i + LATEST_ROWS_BATCH);
    const sql = `SELECT s.id, s.token_id, s.block, s.treasury_balance, s.total_supply, s.ui_multiplier, s.is_baseline, ${REBASE_OPEN_SQL('t.id')}
       FROM tokens t JOIN balance_snapshots s ON s.id IN (
         SELECT id FROM balance_snapshots WHERE token_id = t.id ORDER BY block DESC, id DESC LIMIT 2
       )
       WHERE t.id IN (${ids.map(() => '?').join(', ')})`;
    const rows = (await db.prepare(sql).bind(...ids).all<SnapshotRow & { id: number; token_id: number }>()).results ?? [];
    for (const row of rows) {
      const { token_id, ...rest } = row;
      out.get(token_id)?.push(rest);
    }
  }
  const result = new Map<number, SnapshotRow[]>();
  for (const [id, rows] of out) {
    rows.sort((a, b) => b.block - a.block || b.id - a.id);
    result.set(
      id,
      rows.map(({ block, treasury_balance, total_supply, ui_multiplier, is_baseline, rebase_open }) => ({ block, treasury_balance, total_supply, ui_multiplier, is_baseline, rebase_open }))
    );
  }
  return result;
}

/**
 * The window event read R0 will need for a token, given its latest rows, or null when R0 will not
 * read events (no same-era pair, or the cursor is behind B2). Lets the detector loop issue every
 * token's read as one `db.batch()` and hand the rows back through `runR0`'s `preloaded.events`.
 */
export function r0WindowEventsStatement(db: D1Database, tokenId: number, rows: readonly SnapshotRow[], cursorBlock: number): D1PreparedStatement | null {
  const pair = sameEraPair(rows);
  if (!pair || eraRestarting(rows)) return null;
  const [b1, b2] = pair;
  if (cursorBlock < b2.block) return null;
  return windowEventsStatement(db, tokenId, b1.block, b2.block);
}

/** Inputs the detector loop has already read in bulk; anything missing is read here, per token. */
export interface R0Preloaded {
  /** The token's latest two snapshot rows, most recent first (`loadLatestSnapshotRows`). */
  rows?: readonly SnapshotRow[];
  /** The rows of `r0WindowEventsStatement` for those same rows. */
  events?: readonly EventRow[];
}

export async function runR0(
  db: D1Database,
  tokenId: number,
  treasuries: readonly string[],
  nowIso: string,
  cursorBlock: number,
  preloaded: R0Preloaded = {}
): Promise<'ok' | 'incident' | 'ledger-behind' | 'era-restarting'> {
  const rows = preloaded.rows ?? (await loadLatestRows(db, tokenId));
  const pair = sameEraPair(rows);
  if (!pair) return 'ok';
  if (eraRestarting(rows)) return 'era-restarting';
  const [b1, b2] = pair;

  // The ledger for (B1, B2] is complete only once ingest has reached B2's block. Deferring before
  // touching `events` or writing anything costs a wasted tick at most.
  if (cursorBlock < b2.block) return 'ledger-behind';

  const events = preloaded.events ?? (await windowEventsStatement(db, tokenId, b1.block, b2.block).all<EventRow>()).results ?? [];

  const treasurySet = new Set(treasuries.map((t) => t.toLowerCase()));
  let ledgerTreasuryDelta = 0n;
  let ledgerMintBurnDelta = 0n;

  for (const ev of events) {
    const value = BigInt(ev.value);
    const from = ev.from_addr.toLowerCase();
    const to = ev.to_addr.toLowerCase();

    // R0(a) accumulator, from raw addresses rather than `kind`. Independent ifs: an event with
    // from and to both in the treasury set must count both legs (net zero); do not merge into else-if.
    if (treasurySet.has(to)) ledgerTreasuryDelta += value;
    if (treasurySet.has(from)) ledgerTreasuryDelta -= value;

    // R0(b) accumulator, mint/burn from the zero address. Independent ifs: a 0x0 to 0x0 event must
    // count both legs (net zero); do not merge into else-if.
    if (from === ZERO_ADDR) ledgerMintBurnDelta += value;
    if (to === ZERO_ADDR) ledgerMintBurnDelta -= value;
  }

  const treasuryKnown = treasuries.length > 0 && b1.treasury_balance !== null && b2.treasury_balance !== null;
  let aDiverges = false;
  let aSnapshotDelta = 0n;
  if (treasuryKnown) {
    aSnapshotDelta = BigInt(b2.treasury_balance as string) - BigInt(b1.treasury_balance as string);
    aDiverges = aSnapshotDelta !== ledgerTreasuryDelta;
  }

  const bSnapshotDelta = BigInt(b2.total_supply) - BigInt(b1.total_supply);
  const bDiverges = bSnapshotDelta !== ledgerMintBurnDelta;

  if (!aDiverges && !bDiverges) return 'ok';

  // Raw `totalSupply` and balances are not scaled by the multiplier (it only converts raw units to
  // display units), so a multiplier change between the snapshots cannot account for any part of a
  // raw divergence. It is recorded in the details as context only.
  const multiplierNote =
    b1.ui_multiplier !== null && b2.ui_multiplier !== null && b1.ui_multiplier !== b2.ui_multiplier
      ? ` ui_multiplier=${b1.ui_multiplier}->${b2.ui_multiplier}`
      : '';

  // Dedup against an unresolved incident already covering this exact (token_id, type, window): a
  // migration once made the same (B1,B2] window diverge on two consecutive ticks and a second
  // identical r0a_divergence row was opened (incidents 8168/8169). Plain equality on the structured
  // `window_from_block`/`window_to_block` columns. Scoped to `resolved = 0`: after an incident is
  // resolved, a repeat over the same window is new signal and must be re-flagged. Uses
  // `idx_incidents_token_type_resolved` as prefix.
  const alreadyOpen = async (type: typeof R0A_DIVERGENCE | typeof R0B_DIVERGENCE): Promise<boolean> => {
    const row = await db
      .prepare(
        `SELECT 1 FROM integrity_incidents
           WHERE token_id = ? AND type = ? AND resolved = 0
             AND window_from_block = ? AND window_to_block = ? LIMIT 1`
      )
      .bind(tokenId, type, b1.block, b2.block)
      .first();
    return row !== null;
  };

  const statements: D1PreparedStatement[] = [];
  if (aDiverges && !(await alreadyOpen(R0A_DIVERGENCE))) {
    statements.push(
      db
        .prepare(
          `INSERT INTO integrity_incidents (token_id, opened_at, type, details, window_from_block, window_to_block)
             VALUES (?, ?, '${R0A_DIVERGENCE}', ?, ?, ?)`
        )
        .bind(
          tokenId,
          nowIso,
          `treasury delta mismatch: snapshot_delta=${aSnapshotDelta} ledger_delta=${ledgerTreasuryDelta} ` +
            `b1_block=${b1.block} b2_block=${b2.block}${multiplierNote}`,
          b1.block,
          b2.block
        )
    );
  }
  if (bDiverges && !(await alreadyOpen(R0B_DIVERGENCE))) {
    statements.push(
      db
        .prepare(
          `INSERT INTO integrity_incidents (token_id, opened_at, type, details, window_from_block, window_to_block)
             VALUES (?, ?, '${R0B_DIVERGENCE}', ?, ?, ?)`
        )
        .bind(
          tokenId,
          nowIso,
          `total supply delta mismatch: snapshot_delta=${bSnapshotDelta} ledger_delta=${ledgerMintBurnDelta} ` +
            `b1_block=${b1.block} b2_block=${b2.block}${multiplierNote}`,
          b1.block,
          b2.block
        )
    );
  }
  if (statements.length > 0) await db.batch(statements);

  // A divergence fully deduped against an open incident writes nothing here but still returns
  // 'incident': the pair still diverges, and callers (index.ts's rows_written accounting counts via its
  // own `opened_at = nowIso` query) care whether the pair is still bad, not whether this call inserted.
  return 'incident';
}
