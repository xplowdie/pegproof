/**
 * The only file that names MULT_DB: the multiplier reader's events and cursor (Plan 2), in one
 * statement. Off unless MULTIPLIER_PILL is "1" and the binding exists; off reads nothing. Read-only.
 */
import { MULT_READ_SQL, multReadCapped, toMultiplierEvents, type MultReadRow } from '../../multiplier/src/public-read.js';
import type { MultiplierEvent } from '../../registry/src/multiplier-verdict.js';
import type { Env } from './env.js';
import { REGISTRY } from './registry.gen.js';

export function multiplierEnabled(env: Env): boolean {
  return env.MULTIPLIER_PILL === '1' && !!env.MULT_DB;
}

export interface MultiplierRead {
  /** null when the read failed or hit the cap: the pill goes grey. */
  events: MultiplierEvent[] | null;
  lastBlock: number | null;
  cursorTime: string | null;
}

/** A Robinhood token's underlying is its ticker (registry/src/build.ts sets underlying = ticker). */
const underlyingByAddress = new Map(REGISTRY.map((r) => [r.address.toLowerCase(), r.ticker]));

/** Budget: 0 statements when off; 1 statement, 3 rows when on. */
export async function readMultiplierEvents(env: Env): Promise<MultiplierRead | null> {
  if (!multiplierEnabled(env)) return null;
  try {
    const row = await env.MULT_DB!.prepare(MULT_READ_SQL).first<MultReadRow>();
    // No cursor: the reader has not run, so an empty table means nothing was read, not no changes.
    if (!row || row.last_block === null) return { events: null, lastBlock: null, cursorTime: null };
    const events = multReadCapped(row) ? null : toMultiplierEvents(row, (a) => underlyingByAddress.get(a.toLowerCase()) ?? null);
    return { events, lastBlock: row.last_block, cursorTime: row.cursor_updated_at };
  } catch (e) {
    console.warn(`multiplier read: ${e instanceof Error ? e.message : String(e)}`);
    return { events: null, lastBlock: null, cursorTime: null };
  }
}
