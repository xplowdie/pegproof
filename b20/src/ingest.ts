/**
 * Log ingestion from HyperSync, all the way to the finalized block: the Base RPC serves only the
 * finalized block and pinned state (public RPCs refuse Cloudflare's egress, and keyed free tiers cap
 * eth_getLogs ranges). Logs are stored with INSERT OR IGNORE, so any replay is a no-op, and the cursor
 * moves only from where it was to the last block actually covered.
 */
import { addCounts, decodeAll } from './core/decode.js';
import { filtersFor, subjectOf, tokenFilters } from './core/filters.js';
import type { RawLog } from './core/types.js';
import { B20_START_BLOCK } from './config.js';
import { sleepOf, type Deps, type Env } from './env.js';
import { fetchLogs, HYPERSYNC_PACING_MS } from './hypersync.js';

export const HYPERSYNC_PAGES_PER_TICK = 5;
export const NEW_TOKEN_BACKFILLS_PER_TICK = 5;

/** 9 rows of 10 values per statement (D1 binds at most 100) and 100 statements per batch: one D1 call per ~900 logs. */
const ROWS_PER_INSERT = 9;
const INSERTS_PER_BATCH = 100;
const LOG_ROW = '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

/**
 * Stores a page's decodable logs and adds to `undecoded`, per address, the logs that matched no known
 * event. A log without its block time would corrupt every time window it falls in, and INSERT OR
 * IGNORE would keep it forever: the whole page is refused instead.
 */
export async function insertLogs(db: D1Database, raws: readonly RawLog[], undecoded: Map<string, number>): Promise<void> {
  const bad = raws.find((r) => !(r.blockTime > 0));
  if (bad) throw new Error(`log ${bad.txHash}:${bad.logIndex} has no block time`);
  const page = decodeAll(raws);
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < page.decoded.length; i += ROWS_PER_INSERT) {
    const rows = page.decoded.slice(i, i + ROWS_PER_INSERT);
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, tx_from, tx_to, subject)
           VALUES ${rows.map(() => LOG_ROW).join(', ')}`
        )
        .bind(...rows.flatMap((d) => [d.block, d.blockTime, d.txHash, d.logIndex, d.address, d.event, JSON.stringify(d.args), d.txFrom, d.txTo, subjectOf(d)]))
    );
  }
  for (let i = 0; i < statements.length; i += INSERTS_PER_BATCH) await db.batch(statements.slice(i, i + INSERTS_PER_BATCH));
  addCounts(undecoded, page.undecoded);
}

export async function readCursor(db: D1Database, nowIso = new Date().toISOString()): Promise<number> {
  const [, read] = await db.batch([
    db.prepare('INSERT OR IGNORE INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, ?, ?, ?)').bind(B20_START_BLOCK, B20_START_BLOCK - 1, nowIso),
    db.prepare('SELECT last_block FROM b20_cursor WHERE id = 1'),
  ]);
  return (read!.results as { last_block: number }[])[0]!.last_block;
}

/**
 * Moves the cursor from `from` to `to` only if it is still at `from` and the tracked tokens are still
 * the `tokens` the page was fetched for: a token listed meanwhile (another tick) was not in that page's
 * filters, and its logs in the page's range would be lost behind the cursor.
 */
async function advanceCursor(db: D1Database, from: number, to: number, tokens: number): Promise<boolean> {
  const r = await db
    .prepare('UPDATE b20_cursor SET last_block = ?, updated_at = ? WHERE id = 1 AND last_block = ? AND (SELECT COUNT(*) FROM b20_tokens) = ?')
    .bind(to, new Date().toISOString(), from, tokens)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

async function trackedTokens(db: D1Database): Promise<string[]> {
  return ((await db.prepare('SELECT address FROM b20_tokens ORDER BY address').all<{ address: string }>()).results ?? []).map((r) => r.address);
}

/**
 * Ingests up to the finalized block. Undecodable logs are added to `undecoded` as pages are stored;
 * a HyperSync rate limit ends the paging and propagates, with the pages before it kept.
 */
export async function ingestTick(db: D1Database, env: Env, deps: Deps, finalized: number, undecoded: Map<string, number>): Promise<void> {
  const cursor = await readCursor(db);
  if (finalized <= cursor) return;
  const sleep = sleepOf(deps);
  let tokens = await trackedTokens(db);
  let from = cursor + 1;
  for (let page = 0; page < HYPERSYNC_PAGES_PER_TICK && from <= finalized; page++) {
    if (page > 0) await sleep(HYPERSYNC_PACING_MS);
    const res = await fetchLogs({ url: env.HYPERSYNC_URL, token: env.HYPERSYNC_TOKEN, fromBlock: from, toBlock: finalized, filters: filtersFor(tokens), fetchFn: deps.fetchFn, sleepFn: sleep });
    const covered = Math.min(res.nextBlock - 1, finalized);
    if (covered < from) break;
    await insertLogs(db, res.logs, undecoded);
    if (!(await advanceCursor(db, from - 1, covered, tokens.length))) {
      // Another tick moved the cursor: stop. A token listed meanwhile: fetch the same range again with it.
      if ((await readCursor(db)) !== from - 1) break;
      tokens = await trackedTokens(db);
      continue;
    }
    from = covered + 1;
  }
}

/**
 * Tokens tracked after the main ingest had passed the start block still miss their own logs before
 * that point: one HyperSync page each, a few tokens per tick, until backfilled_to reaches backfill_target.
 */
export async function backfillNewTokens(db: D1Database, env: Env, deps: Deps, undecoded: Map<string, number>): Promise<void> {
  const rows =
    (
      await db
        .prepare('SELECT address, backfilled_to, backfill_target FROM b20_tokens WHERE backfilled_to < backfill_target ORDER BY address LIMIT ?')
        .bind(NEW_TOKEN_BACKFILLS_PER_TICK)
        .all<{ address: string; backfilled_to: number; backfill_target: number }>()
    ).results ?? [];
  const sleep = sleepOf(deps);
  for (const [i, t] of rows.entries()) {
    if (i > 0) await sleep(HYPERSYNC_PACING_MS);
    const res = await fetchLogs({ url: env.HYPERSYNC_URL, token: env.HYPERSYNC_TOKEN, fromBlock: t.backfilled_to + 1, toBlock: t.backfill_target, filters: tokenFilters([t.address]), fetchFn: deps.fetchFn, sleepFn: sleep });
    await insertLogs(db, res.logs, undecoded);
    const covered = Math.min(res.nextBlock - 1, t.backfill_target);
    await db.prepare('UPDATE b20_tokens SET backfilled_to = ? WHERE address = ? AND backfilled_to = ?').bind(covered, t.address, t.backfilled_to).run();
  }
}
