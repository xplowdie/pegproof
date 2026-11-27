/**
 * Pinned state per token at the finalized block, stored only when a field changed: a scheduled
 * multiplier flips with no event, and these rows are the record of it.
 */
import { STATE_FIELDS, type StateFields } from './core/types.js';
import { readState } from './rpc.js';
import type { Sleep } from './sleep.js';

export interface StateRow extends StateFields {
  address: string;
  block: number;
  block_time: number;
}

/** Each token's newest stored state, at or before `atBlock` when given. */
export async function latestStates(db: D1Database, atBlock?: number): Promise<Map<string, StateRow>> {
  const bound = atBlock === undefined ? '' : 'WHERE block <= ?';
  const stmt = db.prepare(
    `SELECT s.address, s.block, s.block_time, s.total_supply, s.ui_multiplier, s.new_ui_multiplier, s.effective_at FROM b20_state s
     JOIN (SELECT address, MAX(block) AS block FROM b20_state ${bound} GROUP BY address) m ON m.address = s.address AND m.block = s.block`
  );
  const rows = ((atBlock === undefined ? stmt : stmt.bind(atBlock)).all<StateRow>().then((r) => r.results ?? []));
  return new Map((await rows).map((r) => [r.address, r]));
}

/** Reads every token's state at the finalized block and stores what changed; returns the tokens read. */
export async function stateTick(
  db: D1Database,
  rpcUrl: string,
  tokens: readonly string[],
  finalized: { number: number; timestamp: number },
  fetchFn: typeof fetch,
  sleep?: Sleep
): Promise<Set<string>> {
  const readOk = new Set<string>();
  if (tokens.length === 0) return readOk;
  const reads = await readState(rpcUrl, tokens, finalized.number, fetchFn, sleep);
  const latest = await latestStates(db);
  const stmts: D1PreparedStatement[] = [];
  for (const [address, r] of reads) {
    if (r instanceof Error) continue;
    readOk.add(address);
    const prev = latest.get(address);
    if (prev && STATE_FIELDS.every((k) => prev[k] === r[k])) continue;
    stmts.push(
      db
        .prepare('INSERT OR IGNORE INTO b20_state (address, block, block_time, total_supply, ui_multiplier, new_ui_multiplier, effective_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(address, finalized.number, finalized.timestamp, r.total_supply, r.ui_multiplier, r.new_ui_multiplier, r.effective_at)
    );
  }
  if (stmts.length) await db.batch(stmts);
  return readOk;
}
