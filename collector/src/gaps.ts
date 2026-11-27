import type { AnchorPoint } from './chain.js';
import { REBASELINE } from './incident-types.js';

/**
 * Stall / gap / rebaseline state machine.
 *
 * ingest.ts can return `{stalled}` on a chunk that exhausts its retries, leaving the cursor where it
 * was; the next tick retries from there. It becomes a problem only if retries keep failing long
 * enough that the unfetched span ages out of the upstream node's event-log retention (state
 * retention was measured >=60d, but events are the constraint here). A 1_500_000-block (~2 day)
 * ceiling on how far the cursor may trail the anchor separates `'stalled'` (retryable) from
 * `'gap-declared'` (declare loss and move on), so the collector does not retry a span whose logs
 * may be gone.
 */

const STALL_GAP_CEILING_BLOCKS = 1_500_000n;

interface LatestTickRow {
  ok: number;
}

interface CursorRow {
  last_block: number;
  last_block_hash: string;
}

/**
 * Takes only an `AnchorPoint` (the caller passes `resolveAnchors(...).anchor`) and the caller's
 * deterministic tick timestamp `nowIso`.
 *
 * Only the most recent `ticks` row is read: a run of failures is broken only by a success, so its
 * `ok` flag alone says whether a stall is active. `ok=1` (or no ticks yet) means nothing to assess,
 * since a successful tick always catches the cursor up to its anchor (ingest.ts's
 * `while (cursor < anchor.number)` loop).
 *
 * If a stall is active, cursor-vs-anchor distance decides escalation. Crossing the ceiling is one
 * transition: the `gaps` insert and the `cursors` jump happen in one `db.batch()`. This function
 * never writes `integrity_incidents`; the caller invokes `rebaseline` after `'gap-declared'`.
 */
export async function assessStall(
  db: D1Database,
  anchor: AnchorPoint,
  nowIso: string
): Promise<'ok' | 'stalled' | 'gap-declared'> {
  const latestTick = await db.prepare('SELECT ok FROM ticks ORDER BY id DESC LIMIT 1').first<LatestTickRow>();
  if (!latestTick || latestTick.ok === 1) return 'ok';

  const cursor = await db
    .prepare('SELECT last_block, last_block_hash FROM cursors WHERE id = 1')
    .first<CursorRow>();
  if (!cursor) return 'ok'; // defensive: no cursor yet means ingest has never run — nothing to assess

  const cursorBlock = BigInt(cursor.last_block);
  const behindBy = anchor.number - cursorBlock;
  if (behindBy <= STALL_GAP_CEILING_BLOCKS) return 'stalled';

  const fromBlock = cursorBlock + 1n;
  const toBlock = anchor.number;
  const reason = `stall exceeded ${STALL_GAP_CEILING_BLOCKS}-block ceiling: cursor was ${behindBy} blocks behind anchor`;

  await db.batch([
    db
      .prepare('INSERT INTO gaps (from_block, to_block, reason, resolved) VALUES (?, ?, ?, 0)')
      .bind(Number(fromBlock), Number(toBlock), reason),
    db
      .prepare('UPDATE cursors SET last_block = ?, last_block_hash = ?, updated_at = ? WHERE id = 1')
      .bind(Number(toBlock), anchor.hash, nowIso),
  ]);

  return 'gap-declared';
}

export interface GapRef {
  from: number;
  to: number;
}

/**
 * Called right after `assessStall` returns `'gap-declared'`. A cursor gap is global (one shared
 * `cursors` row), so the caller passes every tracked token's id.
 *
 * Writes one `integrity_incidents` row per token (`type='rebaseline'`, `resolved=0`, `details` naming
 * the gap's from/to blocks; R0 uses it to restart the reconciliation era), all in a single `db.batch()`.
 *
 * It only opens the incident. `snapshots.ts`'s `takeSnapshots` closes it: the next snapshot for the
 * token is forced to be an `is_baseline=1` row, and writing it flips the incident to `resolved=1` in the
 * same batch. Since rebaseline never writes `balance_snapshots`, two code paths cannot write two
 * baseline rows for one token.
 */
export async function rebaseline(
  db: D1Database,
  tokenIds: readonly number[],
  gapRef: GapRef,
  nowIso: string
): Promise<void> {
  if (tokenIds.length === 0) return;

  const details = `gap from_block=${gapRef.from} to_block=${gapRef.to}`;
  const statements = tokenIds.map((tokenId) =>
    db
      .prepare(
        `INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (?, ?, '${REBASELINE}', ?, 0)`
      )
      .bind(tokenId, nowIso, details)
  );

  await db.batch(statements);
}
