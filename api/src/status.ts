/**
 * One line per running check for the home page, read straight from each worker's database. A database that
 * cannot be read gives null for its line, never an error page: the findings stay readable.
 */
import type { Env } from './env.js';

export interface RobinhoodStatus {
  tokens: number;
  matched: number;
  mismatched: number;
  /** Tokens the last check did not compare: no proof row yet, or the ledger behind the snapshot. */
  unchecked: number;
  /** The last hourly full-history check. */
  checkedAt: string | null;
  block: number | null;
  blockAt: string | null;
}

export interface BaseStatus {
  tokens: number;
  block: number | null;
  blockAt: string | null;
}

export interface SolanaStatus {
  xstocks: number;
  ondo: number;
  readAt: string | null;
}

export interface Status {
  robinhood: RobinhoodStatus | null;
  base: BaseStatus | null;
  solana: SolanaStatus | null;
}

// One pass over token_history_proof for its three figures: the page reads this on every request.
const ROBINHOOD_SQL = `SELECT
  (SELECT COUNT(*) FROM tokens) AS tokens,
  COALESCE(SUM(status = 'match'), 0) AS matched,
  COALESCE(SUM(status = 'mismatch'), 0) AS mismatched,
  MAX(checked_at) AS checkedAt,
  (SELECT last_block FROM cursors WHERE id = 1) AS block,
  (SELECT updated_at FROM cursors WHERE id = 1) AS blockAt
FROM token_history_proof`;

const BASE_SQL = `SELECT
  (SELECT json_array_length(json, '$.tokens') FROM b20_public_summary WHERE id = 1) AS tokens,
  (SELECT last_block FROM b20_cursor WHERE id = 1) AS block,
  (SELECT updated_at FROM b20_cursor WHERE id = 1) AS blockAt`;

const SOLANA_SQL = `SELECT issuer, json_extract(json, '$.tokens') AS tokens, json_extract(json, '$.read_at') AS readAt FROM sol_summary`;

async function attempt<T>(name: string, read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read();
  } catch (e) {
    console.warn(`status ${name}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

const MEMO_MS = 60_000;
let memo: { at: number; status: Promise<Status> } | null = null;

/** The status, read at most once a minute per isolate, like the page's own max-age: a loop of page views costs
 * D1 one read a minute, not one per view. */
export function cachedStatus(env: Env, now = Date.now()): Promise<Status> {
  if (!memo || now - memo.at >= MEMO_MS) memo = { at: now, status: readStatus(env) };
  return memo.status;
}

/** Tests read fresh seeds on every request. */
export function forgetStatus(): void {
  memo = null;
}

export async function readStatus(env: Env): Promise<Status> {
  const [robinhood, base, solana] = await Promise.all([
    attempt('robinhood', async () => {
      const row = await env.DB.prepare(ROBINHOOD_SQL).first<Omit<RobinhoodStatus, 'unchecked'>>();
      return row && { ...row, unchecked: Math.max(0, row.tokens - row.matched - row.mismatched) };
    }),
    attempt('base', async () => {
      const row = await env.B20_DB.prepare(BASE_SQL).first<{ tokens: number | null; block: number | null; blockAt: string | null }>();
      return row && row.tokens !== null ? { ...row, tokens: row.tokens } : null;
    }),
    attempt('solana', async () => {
      const rows = (await env.SOL_DB.prepare(SOLANA_SQL).all<{ issuer: string; tokens: number; readAt: string }>()).results;
      const xstocks = rows.find((r) => r.issuer === 'xstocks');
      const ondo = rows.find((r) => r.issuer === 'ondo');
      if (!xstocks || !ondo) return null;
      const times = rows.map((r) => r.readAt).filter(Boolean).sort();
      return { xstocks: xstocks.tokens, ondo: ondo.tokens, readAt: times[0] ?? null };
    }),
  ]);
  return { robinhood, base, solana };
}
