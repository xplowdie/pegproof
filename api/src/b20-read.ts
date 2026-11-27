/**
 * The only file that names B20_DB: Coinbase's B20 public summary (Plan 1's row) and the monitor's
 * cursor, in one statement. Off unless B20_PUBLIC is "1" and the binding exists; off reads nothing.
 * Read-only: no statement here writes.
 */
import { PUBLIC_SUMMARY_READ_SQL, PUBLIC_SUMMARY_VERSION, type B20PublicSummary, type PublicSummaryReadRow } from '../../b20/src/core/public-summary.js';
import type { Env } from './env.js';

export function b20Enabled(env: Env): boolean {
  return env.B20_PUBLIC === '1' && !!env.B20_DB;
}

/** A take by Coinbase from a holder of one of the tokens it made, listed or not (the monitor's
 * `takes`, on master since 11-19; optional until both branches meet). */
export interface B20Take {
  address: string;
  symbol: string;
  event: 'Seized' | 'BurnedBlocked';
  block: number;
  /** Unix seconds. */
  block_time: number;
  tx_hash: string;
  from: string;
  amount: string;
  /** Whether its token was on Coinbase's list when the summary was built. */
  listed: boolean;
}

export type B20Summary = B20PublicSummary & { takes?: B20Take[] };

export interface B20View {
  /** null when the row is missing, unreadable, or of another version: the pills go grey. */
  summary: B20Summary | null;
  lastBlock: number | null;
  cursorTime: string | null;
}

function parseSummary(json: string | null): B20Summary | null {
  if (!json) return null;
  try {
    const s = JSON.parse(json) as B20Summary;
    return s && s.version === PUBLIC_SUMMARY_VERSION && Array.isArray(s.tokens) ? s : null;
  } catch {
    return null;
  }
}

/** Budget: 0 statements when off; 1 statement, 3 rows when on. A failed read (a missing table, the
 * database unreachable) is an empty view, never an error page: the pills say "not checked yet". */
export async function readB20(env: Env): Promise<B20View | null> {
  if (!b20Enabled(env)) return null;
  try {
    const row = await env.B20_DB!.prepare(PUBLIC_SUMMARY_READ_SQL).first<PublicSummaryReadRow>();
    return { summary: parseSummary(row?.json ?? null), lastBlock: row?.last_block ?? null, cursorTime: row?.cursor_updated_at ?? null };
  } catch (e) {
    console.warn(`b20 read: ${e instanceof Error ? e.message : String(e)}`);
    return { summary: null, lastBlock: null, cursorTime: null };
  }
}
