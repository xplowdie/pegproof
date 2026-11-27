import type { PublicClient } from 'viem';
import { isNodeBehind, readTokenState, type Anchors, type Clients, type TokenRef, type TokenState } from './chain.js';
import { COLLECTOR_ERROR } from './incident-types.js';

/**
 * A token as takeSnapshots needs it: readTokenState's inputs plus the D1 `tokens.id`.
 * `treasuries` holds emission addresses only, so `treasury_balance` is the balance held by the
 * emission address(es). Redemption addresses are not summed; their balance is ~0 (they forward to burn).
 */
export interface SnapshotToken {
  id: number;
  address: string;
  treasuries: readonly string[];
  priceFeed?: { feed: string; decimals: number };
}

export interface SnapshotResult {
  written: number;
  errors: number;
}

/**
 * A token is due for a refresh once its latest snapshot is older than this. Per-token age, not a
 * wall-clock slot, because the cron cadence is irregular (a "first slot of the hour" gate cut
 * hourly coverage from 3,686 to 1,246 rows/day).
 */
export const HOURLY_STALE_MS = 55 * 60 * 1000;

/** How long a token may go unread because the node serving it was behind the anchor block
 * before that opens a collector_error: two hours, the age at which the pages call collection stopped. */
export const NODE_BEHIND_GRACE_MS = 2 * 60 * 60 * 1000;

export type SleepFn = (ms: number) => Promise<void>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Pinned reads for one call's due list run in PINNED_READ_STAGGER_BATCHES waves,
 * PINNED_READ_STAGGER_PAUSE_MS apart (~4.5 s, free in a Worker: waiting on a timer is not CPU
 * time). Alchemy CU/s errors rose 27->51 per run once tokens gained a second treasury address,
 * since readTreasuryBalance calls balanceOf once per address. This limits call rate; the caps in
 * takeSnapshots limit total work per call. Both apply.
 */
export const PINNED_READ_STAGGER_BATCHES = 4;
export const PINNED_READ_STAGGER_PAUSE_MS = 1_500;

/**
 * Returns `min(cap, items.length)` items from a window that starts at `anchorBlock % items.length`
 * and wraps, so a prefix of tokens that keep failing cannot starve the rest. `cap === undefined`
 * returns every item. Used for both the needs-baseline and the stale-refresh bucket.
 */
function capWithRotation<T>(items: readonly T[], cap: number | undefined, anchorBlock: bigint): T[] {
  if (cap === undefined || items.length === 0) return items.slice();
  const boundedCap = Math.max(0, cap);
  if (items.length <= boundedCap) return items.slice();
  const offset = Number(anchorBlock) % items.length;
  return Array.from({ length: boundedCap }, (_, i) => items[(offset + i) % items.length]);
}

/** Splits `items` into exactly `min(maxBatches, items.length)` order-preserving chunks whose sizes
 * differ by at most 1 (9 items / 4 batches -> [3,2,2,2]). */
function splitIntoBatches<T>(items: readonly T[], maxBatches: number): T[][] {
  if (items.length === 0) return [];
  const batches = Math.min(maxBatches, items.length);
  const base = Math.floor(items.length / batches);
  const remainder = items.length % batches;
  const out: T[][] = [];
  let idx = 0;
  for (let i = 0; i < batches; i++) {
    const size = base + (i < remainder ? 1 : 0);
    out.push(items.slice(idx, idx + size));
    idx += size;
  }
  return out;
}

/** readTokenState in up to PINNED_READ_STAGGER_BATCHES waves, `sleepFn`-paused between waves
 * (not before the first). Each wave keeps readTokenState's own 429 retry. */
async function readTokenStateStaggered(
  pinned: PublicClient,
  tokenRefs: readonly TokenRef[],
  blockNumber: bigint,
  sleepFn: SleepFn
): Promise<Map<string, TokenState>> {
  const merged = new Map<string, TokenState>();
  const waves = splitIntoBatches(tokenRefs, PINNED_READ_STAGGER_BATCHES);
  for (let i = 0; i < waves.length; i++) {
    if (i > 0) await sleepFn(PINNED_READ_STAGGER_PAUSE_MS);
    const result = await readTokenState(pinned, waves[i], blockNumber);
    for (const [addr, s] of result) merged.set(addr, s);
  }
  return merged;
}

function collectorErrorIncident(
  db: D1Database,
  tokenId: number,
  nowIso: string,
  message: string
): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO integrity_incidents (token_id, opened_at, type, details) VALUES (?, ?, '${COLLECTOR_ERROR}', ?)`)
    .bind(tokenId, nowIso, message);
}

/**
 * Writes pinned balance snapshots at the anchor block for tokens due this tick. A token is due when
 * its latest snapshot is older than HOURLY_STALE_MS, or it needs a baseline: never snapshotted, or
 * an open rebaseline incident opened at or after its latest snapshot (`>=` because rebaseline()
 * and a snapshot in the same tick share `nowIso`). The baseline insert resolves all of the
 * token's open rebaseline incidents in the same batch; only this function writes snapshots.
 *
 * A successful write also resolves the token's open collector_error incidents in the same batch.
 * A failed read of totalSupply, treasury balance or uiMultiplier opens a collector_error (at most
 * one open per token) and writes nothing; a `null` uiMultiplier (the call reverts: no multiplier)
 * is written as NULL. One token's failure never blocks another's row.
 *
 * Rows are written finalized=1 when the anchor is the finalized block, which resolveAnchors
 * always returns.
 *
 * `nowIso` must be the cron's scheduledTime: staleness is measured against it, and it is stamped
 * on every row and incident.
 *
 * `bootstrapCap` and `staleRefreshCap` bound how many needs-baseline and stale-refresh tokens one
 * call reads (unbounded, a 192-token bootstrap was 641 subrequests). Each bucket is windowed by
 * capWithRotation, so a failing prefix cannot starve the rest; skipped tokens stay due. `undefined`
 * means no cap. The caller spends bootstrapCap across chunks as one per-tick budget but passes the
 * same staleRefreshCap to every chunk. `sleepFn` paces the staggered reads (tests inject it).
 */
export async function takeSnapshots(
  db: D1Database,
  clients: Clients,
  tokens: readonly SnapshotToken[],
  anchor: Anchors,
  nowIso: string,
  bootstrapCap?: number,
  sleepFn: SleepFn = sleep,
  staleRefreshCap?: number
): Promise<SnapshotResult> {
  if (tokens.length === 0) return { written: 0, errors: 0 };

  const ids = tokens.map((t) => t.id);
  const placeholders = ids.map(() => '?').join(',');

  // One read of the denormalized tokens.last_snapshot_ts (written only by this function, in the
  // same batch as each snapshot) instead of a MAX(ts) per token, which cost ~216 statements a tick.
  // NULL means never snapshotted.
  const tokenRows = await db
    .prepare(`SELECT id, last_snapshot_ts FROM tokens WHERE id IN (${placeholders})`)
    .bind(...ids)
    .all<{ id: number; last_snapshot_ts: string | null }>();
  const hasSnapshot = new Set<number>();
  const latestTsByToken = new Map<number, string>();
  for (const row of tokenRows.results ?? []) {
    if (row.last_snapshot_ts === null || row.last_snapshot_ts === undefined) continue; // no snapshot at all for this token
    hasSnapshot.add(row.id);
    latestTsByToken.set(row.id, row.last_snapshot_ts);
  }

  // All open rebaseline incidents, not just the newest: a fresh baseline resolves every one.
  const rebaselineIncidents = await db
    .prepare(
      `SELECT id, token_id, opened_at FROM integrity_incidents
         WHERE type = 'rebaseline' AND resolved = 0 AND token_id IN (${placeholders})`
    )
    .bind(...ids)
    .all<{ id: number; token_id: number; opened_at: string }>();

  const unresolvedRebaselineIdsByToken = new Map<number, number[]>();
  const rebaselineTriggered = new Set<number>();
  for (const row of rebaselineIncidents.results ?? []) {
    const list = unresolvedRebaselineIdsByToken.get(row.token_id) ?? [];
    list.push(row.id);
    unresolvedRebaselineIdsByToken.set(row.token_id, list);

    const latestTs = latestTsByToken.get(row.token_id);
    if (latestTs === undefined || row.opened_at >= latestTs) {
      rebaselineTriggered.add(row.token_id);
    }
  }

  // At most one open collector_error per token, so a sustained failure (e.g. CU/s throttling) does
  // not open, and alert, a new incident every tick.
  const openCollectorErrorRows = await db
    .prepare(
      `SELECT DISTINCT token_id FROM integrity_incidents
         WHERE type = 'collector_error' AND resolved = 0 AND token_id IN (${placeholders})`
    )
    .bind(...ids)
    .all<{ token_id: number }>();
  const hasOpenCollectorError = new Set((openCollectorErrorRows.results ?? []).map((r) => r.token_id));

  const needsBaseline = (tokenId: number): boolean => !hasSnapshot.has(tokenId) || rebaselineTriggered.has(tokenId);

  // Only for tokens that have a baseline; a never-snapshotted token is due via needsBaseline.
  const isStaleEnough = (tokenId: number): boolean => {
    const latestTs = latestTsByToken.get(tokenId);
    if (latestTs === undefined) return false;
    return Date.parse(nowIso) - Date.parse(latestTs) > HOURLY_STALE_MS;
  };

  const needsBaselineTokens = tokens.filter((t) => needsBaseline(t.id));
  const staleRefreshTokensAll = tokens.filter((t) => !needsBaseline(t.id) && isStaleEnough(t.id));

  const cappedBaseline = capWithRotation(needsBaselineTokens, bootstrapCap, anchor.anchor.number);
  const cappedStaleRefresh = capWithRotation(staleRefreshTokensAll, staleRefreshCap, anchor.anchor.number);

  const due = [...cappedBaseline, ...cappedStaleRefresh];
  if (due.length === 0) return { written: 0, errors: 0 };

  const tokenRefs: TokenRef[] = due.map((t) => ({ address: t.address, treasuries: t.treasuries, priceFeed: t.priceFeed }));
  const state = await readTokenStateStaggered(clients.pinned, tokenRefs, anchor.anchor.number, sleepFn);

  const bornFinalized =
    anchor.anchor.number === anchor.finalized.number && anchor.anchor.hash === anchor.finalized.hash;

  const statements: D1PreparedStatement[] = [];
  let written = 0;
  let errors = 0;

  for (const token of due) {
    const s = state.get(token.address);
    if (!s) continue; // defensive: readTokenState always populates every requested address

    const failed = [s.totalSupply, s.treasuryBalance, s.uiMultiplier].find((v): v is Error => v instanceof Error);
    if (failed) {
      errors += 1;
      // A node still behind the anchor block (Alchemy load-balances, and a lagging node can stay
      // behind for longer than a retry waits) is not a problem with this token: while the token
      // was read within NODE_BEHIND_GRACE_MS the row is skipped quietly and read again next tick.
      // Past that, or for a token never read, it opens a collector_error like any other failure,
      // so a node that never catches up still alerts. Once per open incident either way.
      const lastRead = latestTsByToken.get(token.id);
      const quiet = isNodeBehind(failed) && lastRead !== undefined && Date.parse(nowIso) - Date.parse(lastRead) <= NODE_BEHIND_GRACE_MS;
      if (!quiet && !hasOpenCollectorError.has(token.id)) statements.push(collectorErrorIncident(db, token.id, nowIso, failed.message));
      continue;
    }

    const isBaseline = needsBaseline(token.id);
    // A failed price read leaves the price columns NULL - it never skips the supply snapshot or opens an incident.
    const price = s.price instanceof Error ? null : s.price;
    statements.push(
      db
        .prepare(
          `INSERT INTO balance_snapshots
             (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized,
              price_answer, price_decimals, price_updated_at, price_paused)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          token.id,
          nowIso,
          Number(anchor.anchor.number),
          anchor.anchor.hash,
          s.treasuryBalance === null ? null : s.treasuryBalance.toString(),
          s.totalSupply.toString(),
          s.uiMultiplier === null ? null : s.uiMultiplier.toString(),
          isBaseline ? 1 : 0,
          bornFinalized ? 1 : 0,
          price === null ? null : price.answer.toString(),
          price === null ? null : price.decimals,
          price === null ? null : price.updatedAt,
          price === null ? null : price.paused ? 1 : 0
        )
    );
    written += 1;
    hasSnapshot.add(token.id);
    rebaselineTriggered.delete(token.id);

    // Same batch as the insert, so the row and the staleness marker land together; this function is
    // the column's only writer. r0_pending_block records that the new snapshot owes one R0 check, so
    // the detector finds it even if the token sees no further events.
    statements.push(
      db
        .prepare('UPDATE tokens SET last_snapshot_ts = ?, r0_pending_block = ? WHERE id = ?')
        .bind(nowIso, Number(anchor.anchor.number), token.id)
    );

    // A successful read clears transient collector_errors.
    statements.push(
      db
        .prepare(
          `UPDATE integrity_incidents SET resolved = 1
             WHERE token_id = ? AND type = 'collector_error' AND resolved = 0`
        )
        .bind(token.id)
    );

    if (isBaseline) {
      // Resolve the incident(s) that asked for this baseline in the same batch.
      for (const incidentId of unresolvedRebaselineIdsByToken.get(token.id) ?? []) {
        statements.push(db.prepare('UPDATE integrity_incidents SET resolved = 1 WHERE id = ?').bind(incidentId));
      }
    }
  }

  if (statements.length > 0) await db.batch(statements);

  return { written, errors };
}
