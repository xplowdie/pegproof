/**
 * Every D1 read of this worker; api/src never writes. Each export states its budget. Reads go
 * through all(): .first() returns no meta.rows_read, which the budget tests and the guardian
 * (recordRowsRead) depend on.
 */
import { recordRowsRead } from './guardian.js';
import type { Coverage } from './envelope.js';
import { WINDOW_7D_BLOCKS } from '../../collector/src/ledger-windows.js';
import { INTEGRITY, OPERATIONAL } from '../../collector/src/incident-types.js';

async function all<T>(stmt: D1PreparedStatement): Promise<T[]> {
  const res = await stmt.all<T>();
  recordRowsRead(res.meta?.rows_read ?? 0);
  return res.results;
}

async function first<T>(stmt: D1PreparedStatement): Promise<T | null> {
  return (await all<T>(stmt))[0] ?? null;
}

/** One token in public_site_snapshot's `tokens` array: a summary row with `flags` parsed, and the
 * materializer's additive fields (optional: older site JSON lacks them). */
export interface SiteSnapshotToken extends Omit<TokenSummaryRow, 'flags' | 'updated_at'> {
  flags: string[];
  figures?: TokenFiguresJson;
  activity?: ActivityJson;
  history?: HistoryJson | null;
}

/** public_site_snapshot's `json`. `as_of_block` is the collector's cursor when the JSON was built,
 * not per-token freshness: rows can be many passes old, so use each row's `ledger_as_of_block`. */
export interface SiteSnapshot {
  as_of_time: string;
  as_of_block: number;
  last_event_block: number;
  tokens: SiteSnapshotToken[];
  aggregates?: SiteAggregatesJson;
  sentence?: string;
  history?: SiteHistoryJson;
  /** Robinhood's record of use (collector/src/control-record.ts); absent or null until it has been read. */
  control?: ControlRecordJson | null;
}

export interface UseRef {
  block: number;
  time: string;
  tx: string;
}

/** How often each power of Robinhood's role registry was used, as the collector's site JSON carries it. */
export interface ControlRecordJson {
  registry: string;
  since_block: number;
  read_through_block: number;
  read_at: string;
  /** False until the registry's whole history has been read once. */
  complete: boolean;
  blocked: {
    events: number;
    addresses: number;
    unblocked: number;
    /** Newest first and capped; `still_blocked_count` is the exact number. */
    still_blocked: { account: string; at: UseRef }[];
    still_blocked_count?: number;
    last: UseRef | null;
    days: { day: string; blocked: number; unblocked: number; txs: string[]; more: number }[];
  };
  paused: { count: number; uses: { paused: UseRef; unpaused: UseRef | null }[] };
  code: { changes: number; implementation: string | null; last_change: UseRef | null };
  roles: { granted: number; revoked: number; changes: { role: string; account: string; granted: boolean; at: UseRef }[] };
  burns: {
    total: number;
    from_own: number;
    since_block: number | null;
    through_block: number;
    counted_on: string;
    /** When the burns were last counted (every collector pass; the whole ledger once a UTC day). */
    counted_at?: string;
    other_accounts: { account: string; count: number; last_block: number }[];
  };
}

/** One token's full-history check (collector/src/history-proof.ts), as the site JSON carries it.
 * `diff` is everything minted minus everything burned up to the snapshot block, minus the
 * snapshot's total supply, in raw token units; null while the ledger is behind the snapshot. */
export interface HistoryJson {
  status: 'match' | 'mismatch' | 'ledger-behind';
  diff: string | null;
  checked_at: string;
  /** The block this token was compared at; absent in site JSON built before 2026-11-18. */
  snap_block?: number;
  /** Present (true) only while the token's history since launch is still being loaded and its proof
   * does not match yet: the gap is the history not loaded, not a finding. */
  loading?: true;
}

/** A token's full-history check as the API states it, or null before the first check (/v1/series and the
 * token route; the token route adds the block it compared at). */
export function historyOf(r: { history_status?: HistoryJson['status'] | null; history_diff?: string | null; history_checked_at?: string | null }): HistoryJson | null {
  return r.history_status == null || r.history_checked_at == null ? null : { status: r.history_status, diff: r.history_diff ?? null, checked_at: r.history_checked_at };
}

export interface SiteHistoryJson {
  total: number;
  match: number;
  mismatch: number;
  ledger_behind: number;
  /** Tokens still loading their history (counted in neither mismatch nor ledger_behind). Optional:
   * snapshots built before 2026-11-24 do not carry it. */
  loading?: number;
  /** The newest check. */
  checked_at: string | null;
  /** The oldest check and the span of snapshot blocks compared (each token at its own); absent in
   * site JSON built before the collector carried them. */
  oldest_checked_at?: string | null;
  oldest_snap_block?: number | null;
  newest_snap_block?: number | null;
}

/** collector/src/site-aggregates.ts's TokenFigures, restated (that module stays out of reads.ts). */
export interface TokenFiguresJson {
  ticker: string;
  supply: number | null;
  price_usd: number | null;
  price_updated_at: number | null;
  price_paused: boolean;
  usd: number | null;
  change_7d_pct: number | null;
  change_30d_pct: number | null;
}

export interface ActivityJson {
  issues_24h: number;
  redeems_24h: number;
  net_supply_24h: string;
  issues_7d: number;
  redeems_7d: number;
  net_supply_7d: string;
}

export interface MoverJson {
  ticker: string;
  change_7d_pct: number;
}

export interface SiteAggregatesJson {
  total_usd: number;
  priced_tokens: number;
  measured_7d: number;
  grew_7d: number;
  shrank_7d: number;
  flat_7d: number;
  top_growing: MoverJson[];
  top_shrinking: MoverJson[];
}

/** Budget: 1 statement, 1 row (a singleton, id = 1). */
export async function readSiteSnapshot(db: D1Database): Promise<SiteSnapshot | null> {
  const row = await first<{ json: string }>(db.prepare('SELECT json FROM public_site_snapshot WHERE id = 1'));
  return row ? (JSON.parse(row.json) as SiteSnapshot) : null;
}

/** public_token_summary's columns; `flags` stays the raw JSON-array text. */
export interface TokenSummaryRow {
  token_id: number;
  ticker: string;
  address: string;
  state_as_of_block: number | null;
  state_as_of_time: string | null;
  total_supply: string | null;
  treasury_balance: string | null;
  ui_multiplier: string | null;
  ledger_as_of_block: number;
  ledger_coverage_24h: Coverage;
  ledger_coverage_7d: Coverage;
  events_24h: number;
  events_7d: number;
  flags: string;
  updated_at: string;
  /** The hourly full-history check (token_history_proof), null before the first one: read by
   * readTokenSummary, absent from rows built elsewhere. */
  history_status?: HistoryJson['status'] | null;
  history_diff?: string | null;
  history_snap_block?: number | null;
  history_checked_at?: string | null;
}

/** Budget: 1 statement, a few rows. By address: the join goes through tokens.address's UNIQUE
 * index, since public_token_summary has no index on address. */
export async function readTokenSummary(db: D1Database, address: string): Promise<TokenSummaryRow | null> {
  return first<TokenSummaryRow>(
    db
      .prepare(
        `SELECT ps.token_id, ps.ticker, ps.address, ps.state_as_of_block, ps.state_as_of_time,
                ps.total_supply, ps.treasury_balance, ps.ui_multiplier, ps.ledger_as_of_block,
                ps.ledger_coverage_24h, ps.ledger_coverage_7d, ps.events_24h, ps.events_7d,
                ps.flags, ps.updated_at,
                hp.status AS history_status, hp.diff AS history_diff, hp.snap_block AS history_snap_block,
                hp.checked_at AS history_checked_at
         FROM public_token_summary ps JOIN tokens t ON t.id = ps.token_id
         LEFT JOIN token_history_proof hp ON hp.token_id = ps.token_id
         WHERE t.address = ?`
      )
      .bind(address)
  );
}

/** The `events` columns the token page and the paid events route show; `kind` is the raw value. */
export interface EventRow {
  block: number;
  tx_hash: string;
  log_index: number;
  from_addr: string;
  to_addr: string;
  value: string;
  kind: string;
}

export interface HealthRow {
  collection: 'live' | 'degraded' | 'paused';
  cursor_age_blocks: number | null;
  open_gaps: number;
}

/** A snapshot older than this is degraded (/health, the homepage and the token page). */
export const DEGRADED_SNAPSHOT_AGE_MS = 2 * 60 * 60 * 1000;

/** readHealth's rows_read cap on the normal path (exceeded only in a full anchor outage, see readHealth). */
export const READ_HEALTH_ROWS_CAP = 50;

/**
 * Budget: 1 statement, four scalar sub-selects. `collection` comes from freshness, never from
 * `ticks.ok` (a healthy collector logs ~65% ok=0): `paused` with no snapshot ever, `degraded` when
 * the newest snapshot is older than DEGRADED_SNAPSHOT_AGE_MS or an unresolved gap overlaps the 7-day
 * ledger window, else `live`. Nothing ever resolves a gap, so the window (the one the token pages'
 * `ledger_coverage_7d` uses) is what lets an old declared gap age out; `open_gaps` counts the same gaps.
 *
 * `cursor_age_blocks` = last resolved anchor (`ticks.anchor_block`) − `cursors.last_block`: how far
 * the ledger trails the chain head the collector last saw; null when either side is missing. The
 * anchor sub-select only looks at the last 100 ticks: 5 rows_read normally, 104 when none of the
 * last 100 ticks resolved an anchor (both asserted in test/health.test.ts).
 */
export async function readHealth(db: D1Database, now: Date = new Date()): Promise<HealthRow> {
  const [row] = await all<{
    cursor_block: number | null;
    last_snapshot_ts: string | null;
    last_anchor_block: number | null;
    open_gaps: number;
  }>(
    db.prepare(
      `SELECT
         (SELECT last_block FROM cursors WHERE id = 1) AS cursor_block,
         (SELECT ts FROM balance_snapshots ORDER BY ts DESC LIMIT 1) AS last_snapshot_ts,
         (SELECT anchor_block FROM ticks
            WHERE id > (SELECT COALESCE(MAX(id), 0) FROM ticks) - 100 AND anchor_block IS NOT NULL
            ORDER BY id DESC LIMIT 1) AS last_anchor_block,
         (SELECT COUNT(*) FROM gaps
            WHERE resolved = 0 AND to_block >= (SELECT last_block FROM cursors WHERE id = 1) - ?) AS open_gaps`
    ).bind(WINDOW_7D_BLOCKS)
  );
  const cursorBlock = row.cursor_block;
  const lastSnapshotTs = row.last_snapshot_ts;
  const lastAnchorBlock = row.last_anchor_block;
  const openGaps = row.open_gaps;

  const collection: HealthRow['collection'] =
    lastSnapshotTs === null
      ? 'paused'
      : now.getTime() - Date.parse(lastSnapshotTs) > DEGRADED_SNAPSHOT_AGE_MS || openGaps > 0
        ? 'degraded'
        : 'live';

  const cursorAgeBlocks =
    cursorBlock === null || lastAnchorBlock === null ? null : lastAnchorBlock - cursorBlock;

  return { collection, cursor_age_blocks: cursorAgeBlocks, open_gaps: openGaps };
}

/** Page-size caps; a larger `limit` is clamped, not rejected. */
export const EVENTS_PAGE_MAX = 100;
export const INCIDENTS_PAGE_MAX = 100;

/** Clamp a query limit to [1, max]; non-numeric becomes 1. */
export function clampLimit(limit: number, max: number): number {
  return Math.min(Math.max(Math.trunc(limit) || 1, 1), max);
}

/** The `limit` query parameter, `def` when absent, clamped to [1, max]. */
export function queryLimit(url: URL, def: number, max: number): number {
  const raw = url.searchParams.get('limit');
  return clampLimit(raw !== null ? Number(raw) : def, max);
}

/**
 * Budget: 1 statement, newest first through idx_events_token_block. An indexed DESC LIMIT costs
 * about 2 rows_read per row returned (index leaf + row), so 50 events read ~100 rows.
 * `(block, log_index)` is unique within a token, so the `<` keyset never skips or repeats a row.
 */
export async function readEventsPage(
  db: D1Database,
  tokenId: number,
  limit: number,
  cursor: { block: number; logIndex: number } | null
): Promise<EventRow[]> {
  const capped = clampLimit(limit, EVENTS_PAGE_MAX);
  const stmt = cursor
    ? db
        .prepare(
          `SELECT block, log_index, tx_hash, from_addr, to_addr, value, kind
           FROM events
           WHERE token_id = ? AND (block < ? OR (block = ? AND log_index < ?))
           ORDER BY block DESC, log_index DESC LIMIT ?`
        )
        .bind(tokenId, cursor.block, cursor.block, cursor.logIndex, capped)
    : db
        .prepare(
          `SELECT block, log_index, tx_hash, from_addr, to_addr, value, kind
           FROM events WHERE token_id = ? ORDER BY block DESC, log_index DESC LIMIT ?`
        )
        .bind(tokenId, capped);
  return all<EventRow>(stmt);
}

/** One row of the paid incidents feed, with ticker/address joined in (null for an incident with no
 * token). `details` is deliberately not selected: it is collector debugging text, not public. */
export interface IncidentRow {
  /** The keyset of the next page; not published. */
  id: number;
  opened_at: string;
  type: string;
  resolved: number;
  window_from_block: number | null;
  window_to_block: number | null;
  ticker: string | null;
  address: string | null;
}

export type IncidentScope = 'integrity' | 'operational' | 'all';

const INCIDENT_SCOPE_TYPES: Record<IncidentScope, readonly string[]> = {
  integrity: INTEGRITY,
  operational: OPERATIONAL,
  all: [...INTEGRITY, ...OPERATIONAL],
};

export function isIncidentScope(v: string): v is IncidentScope {
  return Object.prototype.hasOwnProperty.call(INCIDENT_SCOPE_TYPES, v);
}

/**
 * Budget: 1 statement. `scope` picks the type allowlist (collector/src/incident-types.ts) as an
 * explicit IN list, never NOT IN, so idx_incidents_type_id serves it; test/incident-types.test.ts
 * fails if the collector can write a type in neither set. The tokens join adds about one row_read
 * per incident that has a token (150 for a 100-row page at 50%).
 */
export async function readIncidents(
  db: D1Database,
  limit: number,
  scope: IncidentScope = 'integrity',
  page: { tokenId?: number; beforeId?: number } = {}
): Promise<IncidentRow[]> {
  const capped = clampLimit(limit, INCIDENTS_PAGE_MAX);
  const types = INCIDENT_SCOPE_TYPES[scope];
  // The plan is pinned, not left to the planner. The integrity types are a handful of rows among
  // thousands of operational ones, and with no `sqlite_stat1` (production has none) SQLite's choice
  // between "walk the primary key newest-first and filter" and "range-scan idx_incidents_type_id" is
  // version-dependent — the stock CLI picks the primary-key walk, which for `integrity` never fills
  // LIMIT and so reads the entire table on every paid request. `INDEXED BY` makes the cheap plan the
  // only plan, and turns a missing index into a loud error instead of a silent full scan: apply the
  // index migration before deploying this code.
  //
  // `all` deliberately has NO WHERE clause rather than an IN-list of every type: every row matches,
  // so the newest-first primary-key walk stops after `capped` rows on any planner, whereas an
  // all-types IN-list routed through the index would sort the whole table to find the newest few.
  // One token: its incidents through (token_id, type, resolved), at most about a hundred, then sorted.
  const index = page.tokenId !== undefined ? 'INDEXED BY idx_incidents_token_type_resolved' : scope === 'all' ? '' : 'INDEXED BY idx_incidents_type_id';
  const where: string[] = [];
  const binds: (string | number)[] = [];
  if (page.tokenId !== undefined) where.push('i.token_id = ?'), binds.push(page.tokenId);
  if (scope !== 'all') where.push(`i.type IN (${types.map(() => '?').join(', ')})`), binds.push(...types);
  if (page.beforeId !== undefined) where.push('i.id < ?'), binds.push(page.beforeId);
  const stmt = db
    .prepare(`SELECT i.id, i.opened_at, i.type, i.resolved, i.window_from_block, i.window_to_block,
              t.ticker, t.address
       FROM integrity_incidents i ${index} LEFT JOIN tokens t ON t.id = i.token_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY i.id DESC LIMIT ?`)
    .bind(...binds, capped);
  return all<IncidentRow>(stmt);
}

/** One `balance_snapshots` row for the paid snapshot route. */
export interface SnapshotRow {
  ts: string;
  block: number;
  block_hash: string;
  treasury_balance: string | null;
  total_supply: string;
  ui_multiplier: string | null;
  finalized: number;
}

/** Budget: 1 statement, 1 row through idx_snap_token_block: the newest finalized snapshot at or
 * before `maxBlock`, or null. */
export async function readSnapshotAtOrBefore(
  db: D1Database,
  tokenId: number,
  maxBlock: number
): Promise<SnapshotRow | null> {
  return first<SnapshotRow>(
    db
      .prepare(
        `SELECT ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, finalized
         FROM balance_snapshots
         WHERE token_id = ? AND block <= ? AND finalized = 1
         ORDER BY block DESC, id DESC LIMIT 1`
      )
      .bind(tokenId, maxBlock)
  );
}

/** What the token page needs beyond `TokenSummaryRow`: price, history windows, activity, and the
 * token's full-history check. A separate read: the JSON routes need only the summary and that check. */
export interface TokenPageSummaryRow extends TokenSummaryRow {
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
  history_status: HistoryJson['status'] | null;
  history_diff: string | null;
  history_checked_at: string | null;
  history_snap_block: number | null;
  /** Robinhood's published multiplier (robinhood_token_multipliers, 1e18-scaled like ui_multiplier)
   * and the UTC day of the list check that read it; null without a stored value. Optional: the
   * paid routes and older fixtures build this row without them. */
  rh_multiplier?: string | null;
  rh_pending_multiplier?: string | null;
  rh_checked_day?: string | null;
  /** history_backfill.state: 'queued', 'loaded' or 'verifying' while the token's history since launch is
   * still being loaded; 'done', 'manual' or null otherwise. Optional: other routes build this row without it. */
  backfill_state?: string | null;
}

const TOKEN_PAGE_SUMMARY_COLUMNS = `ps.token_id, ps.ticker, ps.address, ps.state_as_of_block, ps.state_as_of_time,
                ps.total_supply, ps.treasury_balance, ps.ui_multiplier, ps.ledger_as_of_block,
                ps.ledger_coverage_24h, ps.ledger_coverage_7d, ps.events_24h, ps.events_7d,
                ps.flags, ps.updated_at,
                ps.price_answer, ps.price_decimals, ps.price_updated_at, ps.price_paused,
                ps.supply_7d_ago, ps.supply_30d_ago,
                ps.issues_24h, ps.redeems_24h, ps.net_supply_24h, ps.issues_7d, ps.redeems_7d, ps.net_supply_7d,
                hp.status AS history_status, hp.diff AS history_diff, hp.checked_at AS history_checked_at,
                hp.snap_block AS history_snap_block, hb.state AS backfill_state`;

/** Budget: 1 statement, a handful of rows — the same address -> id seek as `readTokenSummary`,
 * plus primary-key LEFT JOINs onto token_history_proof (no row before the first check) and
 * robinhood_token_multipliers (no row for a token the list check has not stored). Before that
 * table exists (its migration not applied yet) the statement fails, and the same read runs once
 * more without it: 2 statements until the migration is applied. */
export async function readTokenPageSummary(db: D1Database, address: string): Promise<TokenPageSummaryRow | null> {
  try {
    return await first<TokenPageSummaryRow>(
      db
        .prepare(
          `SELECT ${TOKEN_PAGE_SUMMARY_COLUMNS},
                  rm.current_multiplier AS rh_multiplier, rm.pending_multiplier AS rh_pending_multiplier,
                  rm.checked_day AS rh_checked_day
           FROM public_token_summary ps
           JOIN tokens t ON t.id = ps.token_id
           LEFT JOIN token_history_proof hp ON hp.token_id = ps.token_id
           LEFT JOIN history_backfill hb ON hb.token_id = ps.token_id
           LEFT JOIN robinhood_token_multipliers rm ON rm.address = t.address
           WHERE t.address = ?`
        )
        .bind(address)
    );
  } catch (e) {
    if (!isMissingTable(e)) throw e;
  }
  return first<TokenPageSummaryRow>(
    db
      .prepare(
        `SELECT ${TOKEN_PAGE_SUMMARY_COLUMNS}
         FROM public_token_summary ps
         JOIN tokens t ON t.id = ps.token_id
         LEFT JOIN token_history_proof hp ON hp.token_id = ps.token_id
         LEFT JOIN history_backfill hb ON hb.token_id = ps.token_id
         WHERE t.address = ?`
      )
      .bind(address)
  );
}

/** collector/src/token-series.ts's SeriesPoint: [day, block, raw token supply, shares, USD or null]. */
export type SeriesPointJson = [string, number, string, number, number | null];

export interface TokenSeriesJson {
  token_id: number;
  built_day: string;
  multiplier_from: string | null;
  points: SeriesPointJson[];
  gaps: [number, number][];
}

export interface SiteSeriesJson {
  built_day: string;
  /** keyed by lower-case token address */
  sparklines: Record<string, number[]>;
  /** [day, total USD, priced tokens] */
  total_usd: [string, number, number][];
}

/** Budget: 1 statement, 1 row — primary-key lookup of a JSON row bounded at 400 points. */
export async function readTokenSeries(db: D1Database, tokenId: number): Promise<TokenSeriesJson | null> {
  const row = await first<{ json: string }>(db.prepare('SELECT json FROM public_token_series WHERE token_id = ?').bind(tokenId));
  return row ? (JSON.parse(row.json) as TokenSeriesJson) : null;
}

/** One /v1/series manifest row: a token's summary fields and its full-history check. */
export interface ManifestRow {
  ticker: string;
  address: string;
  state_as_of_block: number | null;
  state_as_of_time: string | null;
  ledger_as_of_block: number;
  ledger_coverage_24h: Coverage;
  ledger_coverage_7d: Coverage;
  events_24h: number;
  events_7d: number;
  flags: string;
  history_status: HistoryJson['status'] | null;
  history_diff: string | null;
  history_checked_at: string | null;
}

/** Budget: 1 statement, about two rows_read per token (its summary row plus a primary-key probe of
 * token_history_proof). Unordered: an ORDER BY here is a temp b-tree D1 bills as extra rows_read
 * (measured: 4 reads for 2 tokens instead of 2), so the caller sorts. */
export async function readSeriesManifest(db: D1Database): Promise<ManifestRow[]> {
  return all<ManifestRow>(
    db.prepare(
      `SELECT ps.ticker, ps.address, ps.state_as_of_block, ps.state_as_of_time, ps.ledger_as_of_block,
              ps.ledger_coverage_24h, ps.ledger_coverage_7d, ps.events_24h, ps.events_7d, ps.flags,
              hp.status AS history_status, hp.diff AS history_diff, hp.checked_at AS history_checked_at
       FROM public_token_summary ps LEFT JOIN token_history_proof hp ON hp.token_id = ps.token_id`
    )
  );
}

/** Every token's ledger watermark and coverage, for an envelope about many tokens (the incidents
 * feed): 1 statement, one row read per token. */
export async function readLedgerCoverages(
  db: D1Database
): Promise<Pick<ManifestRow, 'ledger_as_of_block' | 'ledger_coverage_24h' | 'ledger_coverage_7d'>[]> {
  return all(db.prepare('SELECT ledger_as_of_block, ledger_coverage_24h, ledger_coverage_7d FROM public_token_summary'));
}

export interface SnapshotPointRow {
  ts: string;
  block: number;
  total_supply: string;
  treasury_balance: string | null;
  ui_multiplier: string | null;
  finalized: number;
}

/** Budget: 1 statement, newest first through idx_snap_token_ts, about 2 rows_read per point. */
export async function readSnapshotSeries(db: D1Database, tokenId: number, limit: number): Promise<SnapshotPointRow[]> {
  return all<SnapshotPointRow>(
    db
      .prepare(
        `SELECT ts, block, total_supply, treasury_balance, ui_multiplier, finalized
         FROM balance_snapshots WHERE token_id = ? ORDER BY ts DESC LIMIT ?`
      )
      .bind(tokenId, limit)
  );
}

export interface HomeExtras {
  siteSeries: SiteSeriesJson | null;
  latestWeek: string | null;
}

export const NO_HOME_EXTRAS: HomeExtras = { siteSeries: null, latestWeek: null };

/** Budget: 1 statement, a few rows — two scalar sub-selects, a singleton primary-key lookup and a
 * backward walk of the weekly-reports primary key to the newest uncorrected week (a correction key
 * is never the latest week), so the statement always returns exactly one row. The unary + on
 * supersedes keeps the planner off idx_weekly_reports_supersedes, which would read every
 * uncorrected week; measured 2 rows over 21 reports. */
export async function readHomeExtras(db: D1Database): Promise<HomeExtras> {
  const [row] = await all<{ series_json: string | null; latest_week: string | null }>(
    db.prepare(
      `SELECT (SELECT json FROM public_site_series WHERE id = 1) AS series_json,
              (SELECT week FROM public_weekly_reports WHERE +supersedes IS NULL ORDER BY week DESC LIMIT 1) AS latest_week`
    )
  );
  return {
    siteSeries: row.series_json ? (JSON.parse(row.series_json) as SiteSeriesJson) : null,
    latestWeek: row.latest_week,
  };
}

/** collector/src/report-week.ts's frozen payload. */
export interface WeeklyReportJson {
  week: string;
  close_time: string;
  read_at_block: number;
  read_at_time: string;
  frozen_at: string;
  ledger_complete: boolean;
  sentence: string;
  aggregates: SiteAggregatesJson;
  tokens: SiteSnapshotToken[];
}

export interface ReportListRow {
  week: string;
  frozen_at: string;
  ledger_complete: number;
  supersedes: string | null;
}

export interface ReportRow extends ReportListRow {
  closing_block: number;
  report: WeeklyReportJson;
}

/** Ten years of weeks: the list is bounded even though it grows by one row a week. */
export const REPORT_LIST_MAX = 520;

/** Budget: 1 statement, one row read per frozen week (newest first, primary-key order). */
export async function readReportList(db: D1Database): Promise<ReportListRow[]> {
  return all<ReportListRow>(
    db.prepare('SELECT week, frozen_at, ledger_complete, supersedes FROM public_weekly_reports ORDER BY week DESC LIMIT ?').bind(REPORT_LIST_MAX)
  );
}

/** Budget: 1 statement, a few rows. The report named by `key`, any correction whose `supersedes`
 * names it, and the first week ever frozen (to explain an unpublished week) — the derived table
 * makes the statement return one row even when no report matches. */
export async function readReport(db: D1Database, key: string): Promise<{ firstWeek: string | null; rows: ReportRow[] }> {
  const results = await all<{ first_week: string | null; week: string | null; json: string | null; closing_block: number; ledger_complete: number; frozen_at: string; supersedes: string | null }>(
    db
      .prepare(
        `SELECT f.first_week, r.week, r.json, r.closing_block, r.ledger_complete, r.frozen_at, r.supersedes
         FROM (SELECT MIN(week) AS first_week FROM public_weekly_reports) f
         LEFT JOIN public_weekly_reports r ON r.week = ?1 OR r.supersedes = ?1`
      )
      .bind(key)
  );
  const rows: ReportRow[] = [];
  for (const r of results) {
    if (r.week === null || r.json === null) continue;
    rows.push({ week: r.week, frozen_at: r.frozen_at, ledger_complete: r.ledger_complete, supersedes: r.supersedes, closing_block: r.closing_block, report: JSON.parse(r.json) as WeeklyReportJson });
  }
  return { firstWeek: results[0]?.first_week ?? null, rows };
}

/** One public_status_daily row (collector/src/status-daily.ts). */
export interface StatusDayRow {
  day: string;
  ticks_total: number;
  ticks_ok: number;
  ticks_incomplete: number;
  incidents_opened: number;
  incidents_resolved: number;
  updated_at: string;
}

/** The daily token list check's public state; its findings stay private. */
export interface ListCheckState {
  last_check_day: string;
  consecutive_failures: number;
  last_ok_at: string | null;
  /** Tokens on Robinhood's list not in the registry yet, and other open differences: counts only,
   * the findings themselves are never published. */
  unlisted: number;
  other_findings: number;
}

function countFindings(json: string | null): { unlisted: number; other_findings: number } {
  let list: unknown = [];
  try {
    list = JSON.parse(json ?? '[]');
  } catch {
    list = [];
  }
  const all = Array.isArray(list) ? list.filter((f): f is string => typeof f === 'string') : [];
  const unlisted = all.filter((f) => f.startsWith('new:')).length;
  return { unlisted, other_findings: all.length - unlisted };
}

/** What the /status page shows, all from one statement. `days` holds the newest STATUS_DAYS rows,
 * newest first; the totals cover every recorded day. */
export interface StatusData {
  days: StatusDayRow[];
  /** The first day with at least one recorded tick; null when none is recorded. */
  firstDay: string | null;
  recordedDays: number;
  allTotal: number;
  allOk: number;
  allIncomplete: number;
  listCheck: ListCheckState | null;
}

/** Days of public_status_daily the /status table shows. */
export const STATUS_DAYS = 30;

/** True for D1's error when a table a migration adds does not exist yet. */
export function isMissingTable(e: unknown): boolean {
  return /no such table/i.test(e instanceof Error ? e.message : String(e));
}

/**
 * Budget: 1 statement, one row read per recorded day plus about two per shown day (measured 134 for 40 days). A one-row derived
 * table of the all-days totals and the list check state (scalar sub-selects, so a missing list
 * row is NULLs rather than no row), LEFT JOINed to the newest STATUS_DAYS days, so the statement
 * returns at least one row. Null when public_status_daily or robinhood_list_check does not exist
 * yet (collector/migrations/2026-10-status-and-multipliers.sql not applied); any other error throws.
 */
export async function readStatus(db: D1Database): Promise<StatusData | null> {
  type Row = {
    first_day: string | null;
    recorded_days: number | null;
    all_total: number | null;
    all_ok: number | null;
    all_incomplete: number | null;
    list_day: string | null;
    list_failures: number | null;
    list_ok_at: string | null;
    list_findings: string | null;
  } & { [K in keyof StatusDayRow]: StatusDayRow[K] | null };
  let rows: Row[];
  try {
    rows = await all<Row>(
      db
        .prepare(
          `SELECT s.first_day, s.recorded_days, s.all_total, s.all_ok, s.all_incomplete,
                  s.list_day, s.list_failures, s.list_ok_at, s.list_findings,
                  d.day, d.ticks_total, d.ticks_ok, d.ticks_incomplete, d.incidents_opened, d.incidents_resolved, d.updated_at
           FROM (SELECT MIN(CASE WHEN ticks_total > 0 THEN day END) AS first_day,
                        SUM(CASE WHEN ticks_total > 0 THEN 1 ELSE 0 END) AS recorded_days,
                        SUM(ticks_total) AS all_total, SUM(ticks_ok) AS all_ok, SUM(ticks_incomplete) AS all_incomplete,
                        (SELECT last_check_day FROM robinhood_list_check WHERE id = 1) AS list_day,
                        (SELECT consecutive_failures FROM robinhood_list_check WHERE id = 1) AS list_failures,
                        (SELECT last_ok_at FROM robinhood_list_check WHERE id = 1) AS list_ok_at,
                        (SELECT open_findings FROM robinhood_list_check WHERE id = 1) AS list_findings
                 FROM public_status_daily) s
           LEFT JOIN (SELECT * FROM public_status_daily ORDER BY day DESC LIMIT ?) d ON 1
           ORDER BY d.day DESC`
        )
        .bind(STATUS_DAYS)
    );
  } catch (e) {
    if (isMissingTable(e)) return null;
    throw e;
  }
  const head = rows[0];
  const days: StatusDayRow[] = rows
    .filter((r) => r.day !== null)
    .map((r) => ({
      day: r.day as string,
      ticks_total: r.ticks_total ?? 0,
      ticks_ok: r.ticks_ok ?? 0,
      ticks_incomplete: r.ticks_incomplete ?? 0,
      incidents_opened: r.incidents_opened ?? 0,
      incidents_resolved: r.incidents_resolved ?? 0,
      updated_at: r.updated_at ?? '',
    }));
  return {
    days,
    firstDay: head?.first_day ?? null,
    recordedDays: head?.recorded_days ?? 0,
    allTotal: head?.all_total ?? 0,
    allOk: head?.all_ok ?? 0,
    allIncomplete: head?.all_incomplete ?? 0,
    listCheck:
      head?.list_day == null
        ? null
        : {
            last_check_day: head.list_day,
            consecutive_failures: head.list_failures ?? 0,
            last_ok_at: head.list_ok_at,
            ...countFindings(head.list_findings),
          },
  };
}

/** Budget: 1 statement, 1 row: the site snapshot's full-history counts only, extracted in SQL so
 * the whole token list is neither sent nor parsed. Null before the first snapshot or the first
 * full-history check. */
export async function readSiteHistory(db: D1Database): Promise<SiteHistoryJson | null> {
  const row = await first<{ history: string | null }>(
    db.prepare("SELECT json_extract(json, '$.history') AS history FROM public_site_snapshot WHERE id = 1")
  );
  return row?.history ? (JSON.parse(row.history) as SiteHistoryJson) : null;
}

/** Budget: 1 statement, 1 row: the site snapshot's record of use only, extracted in SQL like
 * readSiteHistory, for /robinhood/blocked. Null before the first snapshot or before the record is read. */
export async function readSiteControl(db: D1Database): Promise<ControlRecordJson | null> {
  const row = await first<{ control: string | null }>(
    db.prepare("SELECT json_extract(json, '$.control') AS control FROM public_site_snapshot WHERE id = 1")
  );
  return row?.control ? (JSON.parse(row.control) as ControlRecordJson) : null;
}

/** robinhood_list_check's freshness, as GET /v1/address publishes it: when the registry last
 * matched Robinhood's published list (`at`, the row's last_ok_at; null before the first success)
 * and how many daily checks have failed since. */
export interface ListCheckFreshness {
  at: string | null;
  consecutive_failures: number;
}

/** Budget: 1 statement, at most 1 row (the singleton). Null when the table is empty or does not
 * exist yet; any other error throws. */
export async function readListCheckFreshness(db: D1Database): Promise<ListCheckFreshness | null> {
  let row: { last_ok_at: string | null; consecutive_failures: number | null } | null;
  try {
    row = await first(db.prepare('SELECT last_ok_at, consecutive_failures FROM robinhood_list_check WHERE id = 1'));
  } catch (e) {
    if (isMissingTable(e)) return null;
    throw e;
  }
  return row ? { at: row.last_ok_at ?? null, consecutive_failures: row.consecutive_failures ?? 0 } : null;
}

/** Unresolved R2 mints read per render at most; more means a flood, said in words, not read. */
export const MINTER_EXCEPTIONS_CAP = 200;

/** A scalar subquery (json array text, one element per row) for the home's single statement: R2's
 * mints outside the token's emission set that no review has closed, through idx_anomalies_rule_state.
 * One row more than the cap is read, so the parser can tell a cut list from a full one. The inner
 * ORDER BY follows the index (rule, state, id), so the LIMIT stops the walk: ordered by id alone,
 * SQLite reads every matching row and sorts before the LIMIT (4,505 rows for a 1,500-row flood). The
 * outer ORDER BY puts the at most 201 rows back in id order. */
export const MINTER_EXCEPTIONS_SUBQUERY = `(SELECT json_group_array(json_object('token', address, 'tx_hash', trigger_tx_hash,
        'log_index', trigger_log_index, 'block', window_from_block, 'state', state, 'opened_at', opened_at, 'explanation', explanation))
   FROM (SELECT * FROM (SELECT a.id, t.address, a.trigger_tx_hash, a.trigger_log_index, a.window_from_block, a.state, a.opened_at, a.explanation
           FROM anomalies a JOIN tokens t ON t.id = a.token_id
          WHERE a.rule = 'R2' AND a.state IN ('detected', 'needs_review', 'confirmed')
            AND substr(a.explanation, 1, 13) = 'mint outside '
          ORDER BY a.state, a.id LIMIT ${MINTER_EXCEPTIONS_CAP + 1}) ORDER BY id))`;

export interface MinterException {
  token: string;
  tx_hash: string;
  log_index: number;
  block: number;
  /** The address the mint went to, from R2's explanation. */
  to: string;
  state: 'detected' | 'needs_review' | 'confirmed';
  opened_at: string;
}

export function parseMinterExceptions(json: string | null): { rows: MinterException[]; capped: boolean } {
  const raw = json ? (JSON.parse(json) as (Omit<MinterException, 'to'> & { explanation: string })[]) : [];
  const rows = raw.slice(0, MINTER_EXCEPTIONS_CAP).map(({ explanation, ...r }) => ({
    token: r.token.toLowerCase(),
    tx_hash: r.tx_hash,
    log_index: r.log_index,
    block: r.block,
    to: (/to=(0x[0-9a-fA-F]{40})/.exec(explanation)?.[1] ?? '').toLowerCase(),
    state: r.state,
    opened_at: r.opened_at,
  }));
  return { rows, capped: raw.length > MINTER_EXCEPTIONS_CAP };
}

/**
 * How many backlog rows the detectors' as-of reads, oldest first by id. writeChunk is the only writer
 * of ingest_dirty and each chunk starts at the cursor, so from_block grows with id; a stale caller
 * racing a newer one can insert an older from_block just after, within a tick's rows (at most one
 * per token, 203). 500 rows covers that; the whole backlog is never read on a page view.
 */
export const DETECTOR_BACKLOG_SCAN = 500;

/** What the home's pills need from the collector's database, read in one statement. */
export interface ComparisonData {
  snapshot: SiteSnapshot | null;
  /** The day of the last Robinhood list check, and its open findings' fingerprints. */
  listDay: string | null;
  listFindings: string[];
  minterExceptions: { rows: MinterException[]; capped: boolean };
  /** The first block of the detectors' backlog (ingest_dirty rows past the 'detectors' watermark);
   * null when they are caught up. R2 has read every mint before it. */
  detectorBacklogFrom: number | null;
  latestWeek: string | null;
}

/**
 * Budget: 1 statement, scalar sub-selects only, so it always returns one row: the site snapshot
 * (1 row), the list check (2), R2's open mints through idx_anomalies_rule_state (at most
 * MINTER_EXCEPTIONS_CAP + 1, each with its token by primary key), the detectors' backlog (at most
 * DETECTOR_BACKLOG_SCAN rows of ingest_dirty's primary key past the watermark) and the latest week (a
 * backward walk of its primary key, as readHomeExtras).
 */
export async function readComparisonData(db: D1Database): Promise<ComparisonData> {
  const [row] = await all<{
    snapshot_json: string | null;
    list_day: string | null;
    list_findings: string | null;
    minter_exceptions: string | null;
    backlog_from: number | null;
    latest_week: string | null;
  }>(
    db.prepare(
      `SELECT (SELECT json FROM public_site_snapshot WHERE id = 1) AS snapshot_json,
              (SELECT last_check_day FROM robinhood_list_check WHERE id = 1) AS list_day,
              (SELECT open_findings FROM robinhood_list_check WHERE id = 1) AS list_findings,
              ${MINTER_EXCEPTIONS_SUBQUERY} AS minter_exceptions,
              (SELECT MIN(from_block) FROM (SELECT from_block FROM ingest_dirty
                WHERE id > COALESCE((SELECT last_id FROM dirty_watermarks WHERE consumer = 'detectors'), 0)
                ORDER BY id LIMIT ${DETECTOR_BACKLOG_SCAN})) AS backlog_from,
              (SELECT week FROM public_weekly_reports WHERE +supersedes IS NULL ORDER BY week DESC LIMIT 1) AS latest_week`
    )
  );
  let findings: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row?.list_findings ?? '[]');
    findings = Array.isArray(parsed) ? parsed.filter((f): f is string => typeof f === 'string') : [];
  } catch {
    findings = [];
  }
  return {
    snapshot: row?.snapshot_json ? (JSON.parse(row.snapshot_json) as SiteSnapshot) : null,
    listDay: row?.list_day ?? null,
    listFindings: findings,
    minterExceptions: parseMinterExceptions(row?.minter_exceptions ?? null),
    detectorBacklogFrom: row?.backlog_from ?? null,
    latestWeek: row?.latest_week ?? null,
  };
}
