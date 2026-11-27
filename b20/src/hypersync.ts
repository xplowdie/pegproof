/**
 * HyperSync (Envio) log queries for Base, used for the history backfill. The free tier rate-limits
 * hard: one 429 waits and retries once, a second one is reported so the tick stops its HyperSync work.
 */
import type { RawLog } from './core/types.js';

import type { LogFilter } from './core/filters.js';
import { realSleep, type Sleep } from './sleep.js';

export class HyperSyncRateLimited extends Error {
  constructor() {
    super('HyperSync rate limit (HTTP 429) after one retry');
    this.name = 'HyperSyncRateLimited';
  }
}

const RATE_LIMIT_BACKOFF_MS = 30_000;
/** Between HyperSync calls: the free tier answers 429 to quick bursts. */
export const HYPERSYNC_PACING_MS = 3_000;

const FIELD_SELECTION = {
  block: ['number', 'timestamp'],
  transaction: ['block_number', 'hash', 'from', 'to'],
  log: ['block_number', 'transaction_hash', 'log_index', 'address', 'data', 'topic0', 'topic1', 'topic2', 'topic3'],
};

interface Chunk {
  logs?: Record<string, unknown>[];
  transactions?: Record<string, unknown>[];
  blocks?: Record<string, unknown>[];
}

/** A response's logs joined to their block time and transaction sender and recipient. */
export function toRawLogs(chunks: readonly Chunk[]): RawLog[] {
  const txs = new Map<string, Record<string, unknown>>();
  const times = new Map<number, number>();
  for (const c of chunks) {
    for (const t of c.transactions ?? []) txs.set(String(t.hash).toLowerCase(), t);
    for (const b of c.blocks ?? []) times.set(Number(b.number), Number(BigInt(String(b.timestamp ?? '0x0'))));
  }
  const out: RawLog[] = [];
  for (const c of chunks) {
    for (const l of c.logs ?? []) {
      const txHash = String(l.transaction_hash).toLowerCase();
      const tx = txs.get(txHash);
      const block = Number(l.block_number);
      const blockTime = times.get(block);
      if (!blockTime) throw new Error(`HyperSync answer lacks the time of block ${block}`);
      out.push({
        block,
        blockTime,
        txHash,
        logIndex: Number(l.log_index),
        address: String(l.address).toLowerCase(),
        topics: [l.topic0, l.topic1, l.topic2, l.topic3].filter((t): t is string => typeof t === 'string').map((t) => t.toLowerCase()),
        data: String(l.data ?? '0x'),
        txFrom: tx?.from ? String(tx.from).toLowerCase() : null,
        txTo: tx?.to ? String(tx.to).toLowerCase() : null,
      });
    }
  }
  return out;
}

/**
 * Logs matching any filter in [fromBlock, toBlock] (inclusive; HyperSync's to_block is exclusive).
 * The answer may stop early: nextBlock is where the next call starts, never past toBlock + 1.
 */
export async function fetchLogs(opts: {
  url: string;
  token: string;
  fromBlock: number;
  toBlock: number;
  filters: readonly LogFilter[];
  fetchFn: typeof fetch;
  sleepFn?: Sleep;
}): Promise<{ logs: RawLog[]; nextBlock: number; archiveHeight: number }> {
  const sleep = opts.sleepFn ?? realSleep;
  const body = JSON.stringify({
    from_block: opts.fromBlock,
    to_block: opts.toBlock + 1,
    logs: opts.filters.map((f) => ({ address: f.address, topics: f.topics.map((t) => t ?? []) })),
    field_selection: FIELD_SELECTION,
  });
  let res: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await opts.fetchFn(opts.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.token}` }, body });
    if (res.status !== 429) break;
    if (attempt === 0) await sleep(RATE_LIMIT_BACKOFF_MS);
  }
  if (!res || res.status === 429) throw new HyperSyncRateLimited();
  // The response body is never echoed: a server could repeat the bearer token in an error page.
  if (!res.ok) throw new Error(`HyperSync answered HTTP ${res.status}`);
  const json = (await res.json()) as { data?: Chunk[]; next_block: number; archive_height: number };
  return { logs: toRawLogs(json.data ?? []), nextBlock: Number(json.next_block), archiveHeight: Number(json.archive_height) };
}
