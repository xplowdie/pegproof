/**
 * Automatic history backfill for tokens that join the registry after their first mint: the events
 * between a token's first activity and the block from which live ingest covers it, loaded in
 * bounded chunks by a relay lane instead of by hand.
 *
 * State lives in `history_backfill` (schema.sql): queued → loaded → verifying → done, or manual. This module
 * owns the per-tick bookkeeping (reconcileBackfillQueue) and the relay routes; the events go through
 * ingest.ts's eventStatements, the one write path for tracked-token logs, and never write
 * `ingest_dirty` (the detectors would read a token's whole history as new activity) or `cursors`.
 */
import { queueAlert } from './alerts.js';
import type { Env } from './env.js';
import { TRANSFER_TOPIC, buildChunkQueries, eventStatements, type RawLog } from './ingest.js';
import { BUCKET_BLOCKS, bucketUpsertStatement, groupEventsIntoBuckets } from './materialize.js';
import { REGISTRY } from './registry.gen.js';
import { blockInRange, isValidRawLogShape, jsonResponse } from './relay-http.js';

/** How far before a token's first mint seen by discovery_candidates the backfill starts: a nominal
 * day (~18 chunks). Discovery records the first mint to a known treasury that a relay scan saw,
 * which has matched a token's first real event exactly so far; the margin covers an earlier one. */
export const START_MARGIN_BLOCKS = 855_000;

/** Buckets a loaded token's rebuild covers per tick: at most this many UPSERTs plus one events read. */
export const BACKFILL_BUCKETS_PER_TICK = 100;

/** A queued row that has not moved for this long raises a `review` alert, at most once a day. */
export const STALL_ALERT_MS = 6 * 60 * 60 * 1000;
const STALL_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The widest range one backfill chunk covers. A newly listed token has few events per block range,
 * and 50,000-block chunks have been fetched from the public RPC without a refusal; a relay that
 * meets the RPC's log cap asks for less with `?max_blocks=`. */
export const BACKFILL_CHUNK_BLOCKS = 50_000n;

/** At most this many logs per POST: each is one D1 statement, and an invocation runs about 1,000. A
 * chunk over it is refused with a smaller range to ask for (`retryMaxBlocks`). */
export const BACKFILL_MAX_LOGS = 500;
const MAX_BODY_BYTES = 2_000_000;
const HASH32 = /^0x[0-9a-fA-F]{64}$/;

const REGISTRY_BY_ADDRESS = new Map(REGISTRY.map((e) => [e.address.toLowerCase(), e]));
const REGISTRY_ADDRESSES = new Set(REGISTRY_BY_ADDRESS.keys());

interface QueuedRow {
  token_id: number;
  state: 'queued' | 'loaded' | 'verifying';
  start_block: number | null;
  next_block: number | null;
  end_block: number | null;
  queued_at: string;
  updated_at: string;
  address: string;
  ticker: string;
  first_block: number | null;
  first_supply: string | null;
  proof_status: string | null;
  proof_diff: string | null;
  proof_checked_at: string | null;
}

/**
 * Runs once per tick, after the registry seed. Two statements when nothing is queued:
 *   1. Queues every token without a row, but only once the table holds rows (the migration marks
 *      every token present then `done`), so a fresh database queues nothing. Idempotent, so a tick
 *      that fails here retries on the next one.
 *   2. Settles queued rows: end_block from the first snapshot, a missing start resolved (nothing to
 *      load when the first snapshot shows zero supply, else `manual` and an alert), a row past its
 *      end marked loaded, a token gone from the registry marked manual, and a stall alerted. In the
 *      same read, decides verifying rows from a history proof checked after their buckets were
 *      rebuilt: `match` → done, `mismatch` → manual and a `backfill_mismatch` alert.
 * Returns a tick-note part when something changed, else null. A missing table (collector deployed
 * before the migration) is a no-op; any other error propagates to the tick's own try/catch.
 */
export async function reconcileBackfillQueue(db: D1Database, nowIso: string): Promise<string | null> {
  let queued: number;
  try {
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO history_backfill (token_id, state, start_block, next_block, queued_at, updated_at)
         SELECT t.id, 'queued',
                CASE WHEN d.first_block IS NULL THEN NULL ELSE MAX(d.first_block - ?, 0) END,
                CASE WHEN d.first_block IS NULL THEN NULL ELSE MAX(d.first_block - ?, 0) END,
                ?, ?
         FROM tokens t LEFT JOIN discovery_candidates d ON d.address = lower(t.address)
         WHERE NOT EXISTS (SELECT 1 FROM history_backfill h WHERE h.token_id = t.id)
           AND EXISTS (SELECT 1 FROM history_backfill)`
      )
      .bind(START_MARGIN_BLOCKS, START_MARGIN_BLOCKS, nowIso, nowIso)
      .run();
    queued = res.meta?.changes ?? 0;
  } catch (e) {
    if (/no such table: history_backfill/.test(e instanceof Error ? e.message : String(e))) return null;
    throw e;
  }

  const rows =
    ((
      await db
        .prepare(
          `SELECT h.token_id, h.state, h.start_block, h.next_block, h.end_block, h.queued_at, h.updated_at, t.address, t.ticker,
                  (SELECT MIN(s.block) FROM balance_snapshots s WHERE s.token_id = h.token_id) AS first_block,
                  (SELECT s.total_supply FROM balance_snapshots s WHERE s.token_id = h.token_id ORDER BY s.block, s.id LIMIT 1) AS first_supply,
                  p.status AS proof_status, p.diff AS proof_diff, p.checked_at AS proof_checked_at
           FROM history_backfill h JOIN tokens t ON t.id = h.token_id
             LEFT JOIN token_history_proof p ON p.token_id = h.token_id
           WHERE h.state IN ('queued', 'loaded', 'verifying')`
        )
        .all<QueuedRow>()
    ).results ?? []);

  const counts = { queued, ready: 0, loaded: 0, done: 0, manual: 0, stalled: 0 };
  const writes: D1PreparedStatement[] = [];
  const setState = (tokenId: number, state: 'loaded' | 'done' | 'manual', note: string | null, from: QueuedRow['state'] = 'queued') =>
    writes.push(
      db.prepare('UPDATE history_backfill SET state = ?, note = ?, updated_at = ? WHERE token_id = ? AND state = ?').bind(state, note, nowIso, tokenId, from)
    );

  const stale = (r: QueuedRow) => Date.parse(nowIso) - Date.parse(r.updated_at) >= STALL_ALERT_MS;
  // The relay's lane loads one row at a time, the oldest ready one (handleBackfillNext's order), so a
  // ready row behind it does not move until the head is done: only the head can stall.
  const ready = (r: QueuedRow) =>
    r.state === 'queued' && r.start_block !== null && r.end_block !== null && r.next_block !== null && r.next_block <= r.end_block &&
    REGISTRY_ADDRESSES.has(r.address.toLowerCase());
  const head = rows
    .filter(ready)
    .sort((a, b) => (a.queued_at < b.queued_at ? -1 : a.queued_at > b.queued_at ? 1 : a.token_id - b.token_id))[0];
  const waitingTurn = (r: QueuedRow) => ready(r) && head !== undefined && head.token_id !== r.token_id;
  for (const r of rows) {
    if (!REGISTRY_ADDRESSES.has(r.address.toLowerCase())) {
      setState(r.token_id, 'manual', 'not in registry', r.state);
      counts.manual++;
      continue;
    }
    if (r.state === 'loaded') {
      // The rebuild stamps every step, so only a rebuild that fails or is skipped on every tick gets here.
      if (stale(r)) {
        const sent = await queueAlert(
          db,
          'review',
          `history backfill for ${r.ticker} has stayed loaded for 6 h: its bucket rebuild is not finishing; check the tick notes`,
          nowIso,
          { alertType: 'backfill_stalled', tokenId: r.token_id, windowMs: STALL_ALERT_WINDOW_MS }
        );
        if (sent) counts.stalled++;
      }
      continue;
    }
    if (r.state === 'verifying') {
      // Only a proof checked after the buckets were rebuilt (the row's updated_at, the wall clock at
      // that write) decides it.
      const decided = r.proof_checked_at !== null && r.proof_checked_at > r.updated_at;
      if (decided && r.proof_status === 'match') {
        setState(r.token_id, 'done', 'history proof matched', 'verifying');
        counts.done++;
        continue;
      }
      if (decided && r.proof_status === 'mismatch') {
        setState(r.token_id, 'manual', `history proof mismatch, diff ${r.proof_diff}`, 'verifying');
        counts.manual++;
        await queueAlert(
          db,
          'review',
          `history backfill for ${r.ticker} finished but the full-history proof disagrees (diff ${r.proof_diff}): the start block was probably late; run the manual backfill`,
          nowIso,
          { alertType: 'backfill_mismatch', tokenId: r.token_id }
        );
        continue;
      }
      // ledger-behind, or no proof since the rebuild yet: the next hourly proof decides, unless that
      // takes hours.
      if (stale(r)) {
        const sent = await queueAlert(
          db,
          'review',
          `history backfill for ${r.ticker} has waited 6 h for a history proof after its bucket rebuild (latest proof: ${r.proof_status ?? 'none'}): check the materializer and the hourly proof`,
          nowIso,
          { alertType: 'backfill_stalled', tokenId: r.token_id, windowMs: STALL_ALERT_WINDOW_MS }
        );
        if (sent) counts.stalled++;
      }
      continue;
    }
    if (stale(r) && !waitingTurn(r)) {
      const sent = await queueAlert(
        db,
        'review',
        `history backfill for ${r.ticker} has not advanced for 6 h (next block ${r.next_block ?? 'unknown'}): check the relay's backfill lane`,
        nowIso,
        { alertType: 'backfill_stalled', tokenId: r.token_id, windowMs: STALL_ALERT_WINDOW_MS }
      );
      if (sent) counts.stalled++;
    }
    // Inclusive: live ingest may have passed the first snapshot's block before this token joined it.
    const end = r.end_block ?? r.first_block;
    if (end === null) continue; // no baseline yet: the end is not known
    if (r.end_block === null) {
      writes.push(db.prepare('UPDATE history_backfill SET end_block = ?, updated_at = ? WHERE token_id = ?').bind(end, nowIso, r.token_id));
      counts.ready++;
    }
    if (r.start_block === null) {
      if (r.first_supply === '0') {
        // Live ingest saw the token from before its first mint: there is no earlier history.
        setState(r.token_id, 'loaded', 'nothing before the first snapshot');
        counts.loaded++;
      } else {
        setState(r.token_id, 'manual', 'no discovery record: run the manual backfill');
        counts.manual++;
        await queueAlert(
          db,
          'review',
          `history backfill for ${r.ticker} needs a start block (no discovery record): run the manual backfill`,
          nowIso,
          { alertType: 'backfill_manual', tokenId: r.token_id }
        );
      }
      continue;
    }
    if ((r.next_block ?? r.start_block) > end) {
      setState(r.token_id, 'loaded', null);
      counts.loaded++;
    }
  }
  if (writes.length > 0) await db.batch(writes);

  const changed = Object.entries(counts).filter(([, n]) => n > 0);
  return changed.length === 0 ? null : `backfill ${changed.map(([k, n]) => `${k}=${n}`).join(' ')}`;
}

/** `?max_blocks=` as a span: a positive integer up to BACKFILL_CHUNK_BLOCKS, anything else the cap. */
function backfillSpan(maxBlocksParam: string | null): bigint {
  if (maxBlocksParam === null || !/^[0-9]+$/.test(maxBlocksParam)) return BACKFILL_CHUNK_BLOCKS;
  const requested = BigInt(maxBlocksParam);
  return requested > 0n && requested < BACKFILL_CHUNK_BLOCKS ? requested : BACKFILL_CHUNK_BLOCKS;
}

/**
 * GET /__backfill/next: the next chunk of history to fetch, for the relay's backfill lane. Same shape
 * as GET /__ingest/next (fromBlock, toBlock, anchor, addresses, queries, discoveryQuery) so the relay
 * fetches it the same way: `anchor.number` is the chunk's own end, so the relay takes no block hash,
 * which POST /__backfill does not need. Reads only, and makes no RPC call:
 *   - idle `no-table` before the migration, `ingest-behind` while the cursor trails the newest anchor
 *     a successful tick resolved (live ingest goes first), `nothing-queued` when no queued row has
 *     both ends set (the tick sets them) or its token is gone from the registry (the tick marks it);
 *   - else the oldest such row, from next_block, at most `?max_blocks=` blocks and never past end_block.
 */
export async function handleBackfillNext(env: Env, maxBlocksParam: string | null): Promise<Response> {
  let next: { token_id: number; next_block: number; end_block: number; address: string; behind: number } | null;
  try {
    next = await env.DB.prepare(
      `SELECT h.token_id, h.next_block, h.end_block, t.address,
              COALESCE((SELECT c.last_block FROM cursors c WHERE c.id = 1), -1)
                < COALESCE((SELECT MAX(k.anchor_block) FROM ticks k WHERE k.ok = 1), -1) AS behind
       FROM (SELECT 1) LEFT JOIN history_backfill h
         ON h.state = 'queued' AND h.start_block IS NOT NULL AND h.end_block IS NOT NULL AND h.next_block <= h.end_block
       LEFT JOIN tokens t ON t.id = h.token_id
       ORDER BY h.queued_at, h.token_id
       LIMIT 1`
    ).first();
  } catch (e) {
    if (/no such table: history_backfill/.test(e instanceof Error ? e.message : String(e))) return jsonResponse({ idle: true, reason: 'no-table' });
    throw e;
  }
  if (!next || next.behind) return jsonResponse({ idle: true, reason: 'ingest-behind' });
  const entry = next.token_id === null ? undefined : REGISTRY_BY_ADDRESS.get(next.address.toLowerCase());
  if (!entry) return jsonResponse({ idle: true, reason: 'nothing-queued' });

  const fromBlock = BigInt(next.next_block);
  const last = fromBlock + backfillSpan(maxBlocksParam) - 1n;
  const toBlock = last < BigInt(next.end_block) ? last : BigInt(next.end_block);
  const address = entry.address.toLowerCase();
  const { queries } = buildChunkQueries(new Map([[address, { id: next.token_id, treasuries: entry.treasuries, redemptions: entry.redemptions }]]));
  return jsonResponse({
    upToDate: false,
    lane: 'backfill',
    tokenId: next.token_id,
    fromBlock: fromBlock.toString(),
    toBlock: toBlock.toString(),
    anchor: { number: toBlock.toString(), hash: null },
    addresses: [address],
    queries,
    discoveryQuery: null,
  });
}

/** A posted log the backfill accepts: the queued token's own Transfer (topic0, three 32-byte topics,
 * 32-byte hashes), inside the chunk. Anything else rejects the whole chunk: the four topic queries
 * of GET /__backfill/next never return it, so it means a broken or hostile client. */
function isBackfillLog(x: unknown, address: string, fromBlock: bigint, toBlock: bigint): x is RawLog {
  if (!isValidRawLogShape(x)) return false;
  return (
    x.address.toLowerCase() === address &&
    x.topics.length === 3 &&
    x.topics[0]!.toLowerCase() === TRANSFER_TOPIC &&
    x.topics.every((t) => HASH32.test(t)) &&
    HASH32.test(x.blockHash) &&
    HASH32.test(x.transactionHash) &&
    blockInRange(x, fromBlock, toBlock) !== null
  );
}

/**
 * POST /__backfill: one fetched chunk of a queued token's history, `{ tokenId, fromBlock, toBlock,
 * logs }`. Nothing is written unless the whole body passes: the row is queued and waiting for exactly
 * this `fromBlock` (else 409 `stale`, so the relay asks again), the range ends at or before end_block
 * and spans at most BACKFILL_CHUNK_BLOCKS, at most BACKFILL_MAX_LOGS logs (else 400 with
 * `retryMaxBlocks`), and every log passes isBackfillLog. The events and the next_block advance share
 * one batch; the advance is guarded on next_block, so a second relay posting the same chunk gets 409
 * and its events are no-ops (INSERT OR IGNORE on the events key). No ingest_dirty row, no cursor
 * move. The last chunk marks the row loaded.
 */
export async function handleBackfillPost(request: Request, env: Env): Promise<Response> {
  if (Number(request.headers.get('Content-Length') ?? '0') > MAX_BODY_BYTES) return jsonResponse({ error: 'body too large' }, 400);
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonResponse({ error: 'invalid JSON body' }, 400);
  }
  if (typeof raw !== 'object' || raw === null) return jsonResponse({ error: 'body must be a JSON object' }, 400);
  const body = raw as Record<string, unknown>;
  const tokenId = body.tokenId;
  if (typeof tokenId !== 'number' || !Number.isSafeInteger(tokenId) || tokenId <= 0) return jsonResponse({ error: 'tokenId must be a positive integer' }, 400);
  if (typeof body.fromBlock !== 'string' || typeof body.toBlock !== 'string' || !/^[0-9]+$/.test(body.fromBlock) || !/^[0-9]+$/.test(body.toBlock)) {
    return jsonResponse({ error: 'fromBlock and toBlock must be decimal strings' }, 400);
  }
  if (!Array.isArray(body.logs)) return jsonResponse({ error: 'logs must be an array' }, 400);
  const fromBlock = BigInt(body.fromBlock);
  const toBlock = BigInt(body.toBlock);

  const row = await env.DB.prepare(
    'SELECT h.state, h.next_block, h.end_block, t.address, t.ticker FROM history_backfill h JOIN tokens t ON t.id = h.token_id WHERE h.token_id = ?'
  )
    .bind(tokenId)
    .first<{ state: string; next_block: number | null; end_block: number | null; address: string; ticker: string }>();
  const stale = (r: { state: string; next_block: number | null } | null) => jsonResponse({ stale: true, nextBlock: r?.next_block?.toString() ?? null, state: r?.state ?? null }, 409);
  if (!row || row.state !== 'queued' || row.next_block === null || row.end_block === null || fromBlock !== BigInt(row.next_block)) return stale(row);

  const span = toBlock - fromBlock + 1n;
  if (toBlock < fromBlock || toBlock > BigInt(row.end_block) || span > BACKFILL_CHUNK_BLOCKS) {
    return jsonResponse({ error: `range must end by ${row.end_block} and span at most ${BACKFILL_CHUNK_BLOCKS} blocks` }, 400);
  }
  const address = row.address.toLowerCase();
  const entry = REGISTRY_BY_ADDRESS.get(address);
  if (!entry) return jsonResponse({ error: 'token is not in the registry' }, 400);
  for (const log of body.logs) {
    if (!isBackfillLog(log, address, fromBlock, toBlock)) return jsonResponse({ error: 'a log is not this token\'s Transfer inside the chunk' }, 400);
  }

  const tokenByAddr = new Map([[address, { id: tokenId, treasuries: entry.treasuries, redemptions: entry.redemptions }]]);
  let statements: D1PreparedStatement[];
  try {
    ({ statements } = eventStatements(env.DB, tokenByAddr, body.logs as RawLog[]));
  } catch (e) {
    return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
  // Counted after eventStatements' dedupe: a log matched by two queries is one statement.
  if (statements.length > BACKFILL_MAX_LOGS) {
    if (span > 1n) {
      return jsonResponse({ error: `too many logs: max ${BACKFILL_MAX_LOGS} per chunk`, retryMaxBlocks: (span / 2n).toString() }, 400);
    }
    // One block over the cap cannot shrink further: the token leaves the queue for a human.
    const nowIso = new Date().toISOString();
    const res = await env.DB.prepare(
      "UPDATE history_backfill SET state = 'manual', note = ?, updated_at = ? WHERE token_id = ? AND state = 'queued' AND next_block = ?"
    )
      .bind(`block ${fromBlock} alone holds ${statements.length} events`, nowIso, tokenId, Number(fromBlock))
      .run();
    if ((res.meta?.changes ?? 0) > 0) {
      await queueAlert(
        env.DB,
        'review',
        `history backfill for ${row.ticker}: block ${fromBlock} alone holds ${statements.length} events, over the ${BACKFILL_MAX_LOGS} a chunk may write: run the manual backfill`,
        nowIso,
        { alertType: 'backfill_manual', tokenId }
      );
    }
    return jsonResponse({ error: `too many logs in one block: max ${BACKFILL_MAX_LOGS}; the token is now manual` }, 400);
  }
  const eventCount = statements.length;
  const nextBlock = toBlock + 1n;
  statements.push(
    env.DB.prepare(
      `UPDATE history_backfill SET next_block = ?, state = CASE WHEN ? > end_block THEN 'loaded' ELSE 'queued' END, updated_at = ?
       WHERE token_id = ? AND next_block = ? AND state = 'queued'`
    ).bind(Number(nextBlock), Number(nextBlock), new Date().toISOString(), tokenId, Number(fromBlock))
  );
  const results = await env.DB.batch(statements);
  if ((results[eventCount]?.meta?.changes ?? 0) === 0) {
    return stale(
      await env.DB.prepare('SELECT state, next_block FROM history_backfill WHERE token_id = ?')
        .bind(tokenId)
        .first<{ state: string; next_block: number | null }>()
    );
  }
  let inserted = 0;
  for (let i = 0; i < eventCount; i++) inserted += results[i]?.meta?.changes ?? 0;
  return jsonResponse({ inserted, nextBlock: nextBlock.toString(), done: nextBlock > BigInt(row.end_block) });
}

/**
 * Rebuilds the buckets of the oldest loaded token, BACKFILL_BUCKETS_PER_TICK at a time from
 * bucket_next, then marks it verifying. Each bucket is recomputed absolutely from `events` with the
 * materializer's own grouping and UPSERT, the bucket holding end_block included: it may also hold
 * live events, and an absolute recompute counts both. Runs in the tick's locked publish steps,
 * before materializeTick, so the two never write the same bucket from different reads. From scratch
 * (no bucket_next) it starts at the token's first event, whatever start_block says; a row with no
 * event up to end_block goes straight to verifying. One statement when nothing is
 * loaded; a missing table is a no-op. Returns a tick-note part, or null.
 */
export async function rebuildBackfilledBuckets(db: D1Database, nowIso: string): Promise<string | null> {
  let row: { token_id: number; start_block: number | null; end_block: number | null; bucket_next: number | null } | null;
  try {
    row = await db
      .prepare("SELECT token_id, start_block, end_block, bucket_next FROM history_backfill WHERE state = 'loaded' ORDER BY updated_at, token_id LIMIT 1")
      .first();
  } catch (e) {
    if (/no such table: history_backfill/.test(e instanceof Error ? e.message : String(e))) return null;
    throw e;
  }
  if (!row) return null;
  // Stamped with the wall clock at the write, not the tick's nowIso (its start, or a cron tick's
  // scheduled time): the verdict trusts only a proof checked after this moment, and an overlapping
  // tick's later nowIso must not pass for a proof of the rebuilt buckets.
  const toVerifying = (bucketNext: number | null) =>
    db
      .prepare("UPDATE history_backfill SET bucket_next = ?, state = 'verifying', updated_at = ? WHERE token_id = ? AND state = 'loaded'")
      .bind(bucketNext, new Date().toISOString(), row!.token_id);
  const nothingToRebuild = async () => {
    await toVerifying(null).run();
    return `backfill buckets token=${row!.token_id} none to rebuild, verifying`;
  };
  if (row.end_block === null) return nothingToRebuild();
  let fromBlock = row.bucket_next;
  if (fromBlock === null) {
    // From scratch: the token's first event, so a start_block that was late or missing (the close-out
    // of a manual backfill sets the row back to loaded) still rebuilds every bucket the proof sums.
    const first = await db
      .prepare('SELECT MIN(block) AS block FROM events WHERE token_id = ? AND block <= ?')
      .bind(row.token_id, row.end_block)
      .first<{ block: number | null }>();
    if (first?.block === null || first?.block === undefined) return nothingToRebuild();
    fromBlock = first.block;
  }

  const firstBucket = Math.floor(fromBlock / BUCKET_BLOCKS);
  const endBucket = Math.floor(row.end_block / BUCKET_BLOCKS);
  const lastBucket = Math.min(endBucket, firstBucket + BACKFILL_BUCKETS_PER_TICK - 1);
  const events =
    (
      await db
        .prepare('SELECT token_id, block, kind, value FROM events WHERE token_id = ? AND block >= ? AND block < ?')
        .bind(row.token_id, firstBucket * BUCKET_BLOCKS, (lastBucket + 1) * BUCKET_BLOCKS)
        .all<{ token_id: number; block: number; kind: string; value: string }>()
    ).results ?? [];
  const grouped = groupEventsIntoBuckets(events);
  const statements = [...grouped.values()].map((agg) => bucketUpsertStatement(db, agg, nowIso));
  const bucketNext = (lastBucket + 1) * BUCKET_BLOCKS;
  const finished = lastBucket >= endBucket;
  statements.push(
    finished
      ? toVerifying(bucketNext)
      : db
          .prepare("UPDATE history_backfill SET bucket_next = ?, updated_at = ? WHERE token_id = ? AND state = 'loaded'")
          .bind(bucketNext, new Date().toISOString(), row.token_id)
  );
  await db.batch(statements);
  return `backfill buckets token=${row.token_id} rebuilt=${grouped.size}${finished ? ', verifying' : ''}`;
}
