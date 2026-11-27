/**
 * Read-only inputs for the cross-check and the checkpoint: the multiplier events (from the reader's D1,
 * or from a HyperSync JSON pulled by hand before the reader is deployed), the collector's snapshot
 * steps, and the registry's tokens, all read-only (../../scripts/d1-read.ts).
 */
import { readFileSync } from 'node:fs';
import { REGISTRY } from '../../collector/src/registry.gen.js';
import type { MultiplierEvent } from '../../registry/src/multiplier-verdict.js';
import { toRow, type Row } from '../src/index.js';
import { MULT_READ_SQL, toMultiplierEvents, type MultReadRow } from '../src/public-read.js';
import type { SnapshotStep } from '../src/cross-check.js';
import { d1Query, PEGPROOF_DB } from '../../scripts/d1-read.js';

const underlying = new Map(REGISTRY.map((e) => [e.address.toLowerCase(), (e as { underlying?: string; ticker: string }).underlying ?? e.ticker]));
export const underlyingOf = (address: string): string | null => underlying.get(address.toLowerCase()) ?? null;
export const tickerOf = new Map(REGISTRY.map((e) => [e.address.toLowerCase(), e.ticker]));

export interface EventsRead {
  events: MultiplierEvent[];
  source: string;
  lastBlock: number | null;
  cursorTime: string | null;
}

/** From `--events <file>` (HyperSync JSON: { archive_height, logs }) or `--db <database id>`. */
export async function readEvents(args: readonly string[]): Promise<EventsRead> {
  const file = args.includes('--events') ? args[args.indexOf('--events') + 1] : undefined;
  if (file) {
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { archive_height: number; logs: Record<string, any>[] };
    const rows: Row[] = [];
    for (const l of doc.logs) {
      const blockTime = typeof l.block_time === 'string' ? Number(BigInt(l.block_time)) : Number(l.block_time);
      const row = toRow({ block: Number(l.block_number), blockTime, txHash: String(l.transaction_hash).toLowerCase(), logIndex: Number(l.log_index), address: String(l.address).toLowerCase(), topics: [String(l.topic0).toLowerCase()], data: String(l.data), txFrom: null, txTo: null });
      if (row) rows.push(row);
    }
    rows.sort((a, b) => a.block - b.block || a.log_index - b.log_index);
    return { events: toMultiplierEvents({ events_json: JSON.stringify(rows), last_block: null, cursor_updated_at: null }, underlyingOf), source: file, lastBlock: doc.archive_height, cursorTime: null };
  }
  const db = args.includes('--db') ? args[args.indexOf('--db') + 1] : undefined;
  if (!db) throw new Error('give --events <hypersync json> or --db <pegproof-multiplier database id>');
  const [row] = await d1Query<MultReadRow>(db, MULT_READ_SQL);
  return { events: toMultiplierEvents(row!, underlyingOf), source: `pegproof-multiplier ${db}`, lastBlock: row!.last_block, cursorTime: row!.cursor_updated_at };
}

/** Consecutive finalized snapshots of one token whose multipliers differ (the window is computed in D1). */
export async function snapshotSteps(): Promise<SnapshotStep[]> {
  const rows = await d1Query<{ token: string; prev_ts: string; ts: string; prev_mult: string; mult: string }>(
    PEGPROOF_DB,
    `SELECT t.address AS token, s.prev_ts, s.ts, s.prev_mult, s.ui_multiplier AS mult
       FROM (SELECT token_id, ts, ui_multiplier,
                    LAG(ui_multiplier) OVER (PARTITION BY token_id ORDER BY block) AS prev_mult,
                    LAG(ts) OVER (PARTITION BY token_id ORDER BY block) AS prev_ts
               FROM balance_snapshots WHERE ui_multiplier IS NOT NULL AND finalized = 1) s
       JOIN tokens t ON t.id = s.token_id
      WHERE s.prev_mult IS NOT NULL AND s.prev_mult != s.ui_multiplier`
  );
  return rows.map((r) => ({ token: r.token.toLowerCase(), from_time: Date.parse(r.prev_ts) / 1000, to_time: Date.parse(r.ts) / 1000, from: r.prev_mult, to: r.mult }));
}
