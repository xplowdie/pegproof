/** What the api reads from this database: the events and the cursor in one statement. */
import type { MultiplierEvent } from '../../registry/src/multiplier-verdict.js';

export const ROBINHOOD_CHAIN_ID = 4663;

/** More rows than this means something is wrong (the registry's tokens change a few times a quarter):
 * the api then shows the pill grey instead of reading an unbounded table. */
export const MULT_READ_CAP = 5_000;

export function multReadSql(cap: number): string {
  return `SELECT
  (SELECT json_group_array(json_object('block', block, 'block_time', block_time, 'tx_hash', tx_hash, 'log_index', log_index,
          'address', address, 'event', event, 'old', old, 'new', new, 'effective_at', effective_at))
     FROM (SELECT * FROM mult_events ORDER BY block, log_index LIMIT ${cap + 1})) AS events_json,
  (SELECT last_block FROM mult_cursor WHERE id = 1) AS last_block,
  (SELECT updated_at FROM mult_cursor WHERE id = 1) AS cursor_updated_at`;
}

export const MULT_READ_SQL = multReadSql(MULT_READ_CAP);

/** True when the read hit the cap: the events are incomplete and must not color a pill. */
export function multReadCapped(row: MultReadRow, cap: number = MULT_READ_CAP): boolean {
  return (JSON.parse(row.events_json || '[]') as unknown[]).length > cap;
}

export interface MultReadRow {
  events_json: string;
  last_block: number | null;
  cursor_updated_at: string | null;
}

interface StoredEvent {
  block: number;
  block_time: number;
  tx_hash: string;
  log_index: number;
  address: string;
  event: string;
  old: string | null;
  new: string;
  effective_at: number;
}

/** The registry's tokens' events as the Multiplier rule takes them; other contracts are dropped. */
export function toMultiplierEvents(row: MultReadRow, underlyingOf: (address: string) => string | null): MultiplierEvent[] {
  const out: MultiplierEvent[] = [];
  for (const e of JSON.parse(row.events_json || '[]') as StoredEvent[]) {
    const underlying = underlyingOf(e.address);
    if (!underlying) continue;
    const kind = e.event === 'UIMultiplierUpdateCancelled' ? 'cancelled' : e.event === 'UIMultiplierUpdated' && e.effective_at > e.block_time ? 'scheduled' : 'instant';
    out.push({
      chain_id: ROBINHOOD_CHAIN_ID,
      token: e.address,
      underlying,
      block: e.block,
      block_time: e.block_time,
      tx_hash: e.tx_hash,
      log_index: e.log_index,
      kind,
      old: e.old,
      new: e.new,
      effective_at: e.effective_at,
    });
  }
  return out;
}
