/**
 * How much each active minter of a listed token can mint now: the supply manager's own
 * estimatedAllowance (its refill included) and maxAllowances, read at the finalized block every tick
 * and kept as the latest value per (token, caller).
 */
import { pairKey, readAllowances } from './rpc.js';
import type { Sleep } from './sleep.js';

/** The caller events in log order, for listed tokens only. INDEXED BY: with the subject filter the planner
 * would pick the subject index and read every log of every listed token; a missing index fails loudly.
 * A supply manager log that names a token has that token as its subject (filters.ts subjectOf). */
export const ACTIVE_PAIRS_SQL = `SELECT subject AS token, lower(json_extract(args, '$.caller')) AS caller, event
  FROM b20_logs INDEXED BY idx_b20_logs_caller_events WHERE event IN ('CallerConfigured', 'CallerRemoved')
    AND subject IN (SELECT address FROM b20_tokens WHERE address NOT IN (SELECT address FROM b20_off_list))
  ORDER BY block, log_index`;

/** Every stored read: the tick compares with it, the summary build publishes it. */
export const ALLOWANCE_STATE_SQL = 'SELECT token, caller, block, block_time, available, max_allowance AS max FROM b20_allowance_state';
export interface AllowanceRow {
  token: string;
  caller: string;
  block: number;
  block_time: number;
  available: string;
  max: string;
}

function foldPairs(rows: readonly { token: string; caller: string; event: string }[]): { token: string; caller: string }[] {
  const active = new Map<string, { token: string; caller: string }>();
  for (const r of rows) {
    if (r.event === 'CallerConfigured') active.set(pairKey(r), { token: r.token, caller: r.caller });
    else active.delete(pairKey(r));
  }
  return [...active.values()];
}

/** Every (token, caller) configured by CallerConfigured and not removed by a later CallerRemoved. */
export async function activePairs(db: D1Database): Promise<{ token: string; caller: string }[]> {
  return foldPairs((await db.prepare(ACTIVE_PAIRS_SQL).all<{ token: string; caller: string; event: string }>()).results ?? []);
}

/** Whether a read changes what the public summary says: a new pair, a new maximum, less available (a
 * mint), or the refill crossing a tenth of the maximum (reaching it included). Each refill step moves every
 * block; publishing all of them would rebuild the summary (two scans of b20_logs) on every tick while a
 * minter refills, and publishing none would leave "available now" up to a day behind. */
function worthRebuild(old: AllowanceRow | undefined, read: { available: string; max: string }): boolean {
  if (!old || old.max !== read.max) return true;
  const was = BigInt(old.available);
  const now = BigInt(read.available);
  if (now < was) return true;
  const max = BigInt(read.max);
  const tenth = (v: bigint) => (max === 0n ? 0n : (v * 10n) / max);
  return tenth(now) > tenth(was);
}

/**
 * Reads every active pair at `finalized`, stores each successful read (a failed one keeps its previous
 * row), deletes the rows of pairs no longer active, and returns whether the public summary should be
 * rebuilt: a row added or deleted, or a read worth publishing (worthRebuild).
 */
export async function allowanceTick(
  db: D1Database,
  rpcUrl: string,
  finalized: { number: number; timestamp: number },
  fetchFn: typeof fetch,
  sleep?: Sleep
): Promise<boolean> {
  const [pairRows, storedRows] = await db.batch([db.prepare(ACTIVE_PAIRS_SQL), db.prepare(ALLOWANCE_STATE_SQL)]);
  const pairs = foldPairs((pairRows?.results ?? []) as { token: string; caller: string; event: string }[]);
  const prev = new Map(((storedRows?.results ?? []) as AllowanceRow[]).map((r) => [pairKey(r), r]));
  const active = new Set(pairs.map(pairKey));
  const stmts: D1PreparedStatement[] = [];
  let changed = false;
  for (const [key, r] of prev) {
    if (active.has(key)) continue;
    stmts.push(db.prepare('DELETE FROM b20_allowance_state WHERE token = ? AND caller = ?').bind(r.token, r.caller));
    changed = true;
  }
  const reads = await readAllowances(rpcUrl, pairs, finalized.number, fetchFn, sleep);
  for (const p of pairs) {
    const r = reads.get(pairKey(p));
    if (!r || r instanceof Error) continue;
    changed ||= worthRebuild(prev.get(pairKey(p)), r);
    stmts.push(
      db
        .prepare('INSERT OR REPLACE INTO b20_allowance_state (token, caller, block, block_time, available, max_allowance) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(p.token, p.caller, finalized.number, finalized.timestamp, r.available, r.max)
    );
  }
  if (stmts.length) await db.batch(stmts);
  return changed;
}
