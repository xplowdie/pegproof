import { HttpRequestError, RpcRequestError, numberToHex, type PublicClient } from 'viem';
import { PLATFORM_TREASURY_ADDRESSES, PLATFORM_REDEMPTION_ADDRESSES } from './registry.gen.js';

/**
 * Incremental event ingestion: cursor -> anchor.
 *
 * Uses the non-batch public logs client (`Clients.logs`, chain.ts), never the pinned Alchemy client
 * (free tier caps getLogs at 10 blocks). RH RPC rate-limits eth_getLogs from Workers' shared egress
 * IPs (HTTP 429 in ~75s bursts), and under a batched transport a 429 crashes viem's batch-response
 * mapper with an error this module cannot classify. See LOGS_CLIENT_CONFIG (chain.ts).
 *
 * Retries live here, not in viem. `client.request` wraps every error in UnknownRpcError and retries
 * internally (retryCount 3). `client.transport.request` (used via `rawRequest`) is the raw transport
 * function: one call, verbatim error. So `withRetry` is the only retry layer for getLogs and
 * getBlockByNumber. resolveAnchors (chain.ts) calls getBlock as a public action and keeps viem's retry.
 *
 * Four topic-filtered queries per chunk (mints, burns, from-treasury, to-treasury) replace a single
 * unfiltered getLogs: across all tracked addresses that exceeded the RPC's 10,000-log cap (750 blocks
 * returned 9,081 logs, ~12 logs/block), while the filtered queries returned 1-4 logs over 6000 blocks.
 *
 * kind='transfer' rows are not ingested: no detector reads them (R1 issue/redeem/mint/burn; R0
 * treasury/zero flows; R3 treasury outflows; R5 mints). 'transfer' stays in classify() as a fallback.
 *
 * Retry tiers: `withRetry` re-classifies each error. A non-429 failure gets <=2 retries at ~400ms. A 429
 * (HttpRequestError status 429 or RpcRequestError code 429) gets a separate budget of 4 retries 18s
 * apart, sized to outlast the ~75s burst (4*18s=72s). The sleeps cost no CPU.
 *
 * Wall-time budget: `ingest`'s `budgetMs` (default ~5 min) bounds retry time across the whole call.
 * Before each sleep `withRetry` checks the deadline and, once passed, throws the last real error. This
 * keeps a persistent 429 burst across four queries from threatening the scheduled-handler wall-time
 * ceiling; the next tick catches up. `sleepFn` is injectable so tests skip real waits.
 */

export const TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as const;

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
export const ZERO_TOPIC = '0x' + '0'.repeat(64);

export const MAX_CHUNK_BLOCKS = 6000n;

// Quick tier: non-429 transport errors.
const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 400;

// Slow tier: 429-shaped errors only. 4*18s=72s, sized to outlast the measured ~75s burst.
const MAX_429_RETRIES = 4;
const RATE_LIMIT_RETRY_DELAY_MS = 18_000;

// Tick-level wall-time budget (~5 minutes).
const WALL_TIME_BUDGET_MS = 5 * 60 * 1000;

export type SleepFn = (ms: number) => Promise<void>;

export interface AnchorPoint {
  number: bigint;
  hash: string;
}

export interface TokenEntry {
  id: number;
  treasuries: readonly string[];
  /** Disjoint redemption/burn-origin address set; optional, defaults to [] where consumed. */
  redemptions?: readonly string[];
}

export type TokenByAddr = Map<string, TokenEntry>;

export type IngestResult =
  | { from: bigint; to: bigint; inserted: number; chunks: number }
  | { stalled: string };

export interface RawLog {
  address: string;
  blockHash: string;
  blockNumber: string;
  data: string;
  logIndex: string;
  topics: string[];
  transactionHash: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Calls the transport's raw request fn, bypassing client.request's retry and error wrapping. */
function rawRequest<T>(client: PublicClient, method: string, params: unknown[]): Promise<T> {
  const req = (client.transport as { request: (args: { method: string; params: unknown[] }) => Promise<T> })
    .request;
  return req({ method, params });
}

/**
 * True for a typed HttpRequestError with status 429 or RpcRequestError with code 429. Typed checks
 * only: anything else falls to the quick retry tier.
 */
function is429(e: unknown): boolean {
  if (e instanceof HttpRequestError && e.status === 429) return true;
  if (e instanceof RpcRequestError && e.code === 429) return true;
  return false;
}

/**
 * Two-tier, deadline-aware retry. Each error is re-classified, so the tier and its attempt budget
 * follow that attempt's own error. `deadline` is an absolute `Date.now()` timestamp checked before
 * every sleep; once passed, the last real error is thrown.
 */
async function withRetry<T>(fn: () => Promise<T>, sleepFn: SleepFn, deadline: number): Promise<T> {
  let lastErr: unknown;
  let quickLeft = MAX_RETRIES;
  let slowLeft = MAX_429_RETRIES;

  for (;;) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const rateLimited = is429(e);
      const budgetLeft = rateLimited ? slowLeft : quickLeft;
      if (budgetLeft <= 0) throw lastErr;
      if (Date.now() >= deadline) throw lastErr; // deadline passed: stall with the real error
      if (rateLimited) {
        slowLeft -= 1;
        await sleepFn(RATE_LIMIT_RETRY_DELAY_MS);
      } else {
        quickLeft -= 1;
        await sleepFn(RETRY_DELAY_MS);
      }
    }
  }
}

/** Last 20 bytes of a 32-byte-padded topic, lowercased (topics[1]=from, topics[2]=to). Shared with
 * index.ts's discovery-candidate validation so topics decode one way. */
export function topicToAddress(topic: string): string {
  return ('0x' + topic.slice(-40)).toLowerCase();
}

/** 32-byte left-padded topic value for an address, lowercased. */
function addressToTopic(addr: string): string {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}

// Platform-wide vetted address sets (registry.gen.ts, from gen-registry.ts's KNOWN_*_ADDRESSES).
// classify() consults them for every token regardless of per-token attribution: empty per-token
// attribution is missing evidence, not proof that an address is not a platform emission/redemption address.
// R0 never reads `events.kind`, so a change to these sets needs no rebaseline. R1/R3/R5 do read it:
// events ingested before a set change keep their stamped kind until a backfill reclassifies them.
const PLATFORM_TREASURY_SET = new Set(PLATFORM_TREASURY_ADDRESSES.map((a) => a.toLowerCase()));
const PLATFORM_REDEMPTION_SET = new Set(PLATFORM_REDEMPTION_ADDRESSES.map((a) => a.toLowerCase()));

/**
 * Precedence: mint/burn first, so a mint to a treasury or a burn from a redemption address stays
 * 'mint'/'burn'. Then:
 *   from ∈ emission (treasuries or platform treasury set)       -> 'issue'
 *   to   ∈ emission                                             -> 'redeem'
 *   to   ∈ redemption (redemptions or platform redemption set)  -> 'redeem' (holder sending to the
 *                                                                  burner, ahead of its burn leg)
 *   from ∈ redemption                                           -> 'transfer' (a move out that is not
 *                                                                  a burn; never 'issue')
 *   otherwise                                                   -> 'transfer' (defensive fallback)
 * The platform sets apply on top of `treasuries`/`redemptions`, so a fully unattributed token still
 * classifies a platform address correctly.
 */
export function classify(
  from: string,
  to: string,
  treasuries: readonly string[],
  redemptions: readonly string[] = []
): string {
  if (from === ZERO_ADDR) return 'mint';
  if (to === ZERO_ADDR) return 'burn';
  const treasurySet = new Set(treasuries.map((t) => t.toLowerCase()));
  if (treasurySet.has(from) || PLATFORM_TREASURY_SET.has(from)) return 'issue';
  if (treasurySet.has(to) || PLATFORM_TREASURY_SET.has(to)) return 'redeem';
  const redemptionSet = new Set(redemptions.map((r) => r.toLowerCase()));
  if (redemptionSet.has(to) || PLATFORM_REDEMPTION_SET.has(to)) return 'redeem';
  if (redemptionSet.has(from) || PLATFORM_REDEMPTION_SET.has(from)) return 'transfer';
  return 'transfer';
}

function getLogsRaw(
  client: PublicClient,
  addresses: string[],
  topics: (string | string[] | null)[],
  fromBlock: bigint,
  toBlock: bigint
): Promise<RawLog[]> {
  return rawRequest<RawLog[]>(client, 'eth_getLogs', [
    { address: addresses, topics, fromBlock: numberToHex(fromBlock), toBlock: numberToHex(toBlock) },
  ]);
}

/** One `eth_getLogs` topic filter: topic0, then per position a value, an OR-list, or null (any). */
export type LogQuery = Array<string | string[] | null>;

/**
 * The topic-filtered queries for one chunk, shared by the tick's own ingest and `GET /__ingest/next`
 * so the relay fetches exactly what a tick would:
 *   1. mints:          [TRANSFER, ZERO32]
 *   2. burns:          [TRANSFER, null, ZERO32]
 *   3. from-treasury:  [TRANSFER, [operational topics]]        (skipped if none)
 *   4. to-treasury:    [TRANSFER, null, [operational topics]]  (skipped if none)
 * The operational topics are every token's emission and redemption addresses plus the platform-wide
 * sets, because classify() treats those as authoritative whatever a token's own attribution says: an
 * address the query omitted would never be fetched, and so never classified.
 */
export function buildChunkQueries(tokenByAddr: TokenByAddr): { addresses: string[]; treasuryTopics: string[]; queries: LogQuery[] } {
  const operational = new Set<string>();
  for (const entry of tokenByAddr.values()) {
    for (const t of entry.treasuries) operational.add(t.toLowerCase());
    for (const r of entry.redemptions ?? []) operational.add(r.toLowerCase());
  }
  for (const a of PLATFORM_TREASURY_ADDRESSES) operational.add(a.toLowerCase());
  for (const a of PLATFORM_REDEMPTION_ADDRESSES) operational.add(a.toLowerCase());
  const treasuryTopics = Array.from(operational).map(addressToTopic);

  const queries: LogQuery[] = [
    [TRANSFER_TOPIC, ZERO_TOPIC],
    [TRANSFER_TOPIC, null, ZERO_TOPIC],
  ];
  if (treasuryTopics.length > 0) {
    queries.push([TRANSFER_TOPIC, treasuryTopics]);
    queries.push([TRANSFER_TOPIC, null, treasuryTopics]);
  }
  return { addresses: Array.from(tokenByAddr.keys()), treasuryTopics, queries };
}

/**
 * Runs every query of `buildChunkQueries`. A query that exhausts its retries throws and stalls the
 * whole chunk; no partial writes. A log can match two queries (a mint to a treasury), so results are
 * deduped by (tx_hash, log_index). INSERT OR IGNORE is only a backstop.
 */
async function fetchChunkLogs(
  client: PublicClient,
  addresses: string[],
  queries: LogQuery[],
  fromBlock: bigint,
  toBlock: bigint,
  sleepFn: SleepFn,
  deadline: number
): Promise<RawLog[]> {
  const merged: RawLog[] = [];
  for (const topics of queries) {
    merged.push(...(await withRetry(() => getLogsRaw(client, addresses, topics, fromBlock, toBlock), sleepFn, deadline)));
  }

  const seen = new Set<string>();
  const deduped: RawLog[] = [];
  for (const log of merged) {
    const key = `${log.transactionHash}|${log.logIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(log);
  }
  return deduped;
}

interface ChunkFetch {
  logs: RawLog[];
  hash: string;
}

async function fetchChunk(
  client: PublicClient,
  addresses: string[],
  queries: LogQuery[],
  fromBlock: bigint,
  toBlock: bigint,
  anchor: AnchorPoint,
  sleepFn: SleepFn,
  deadline: number
): Promise<ChunkFetch> {
  const logs = await fetchChunkLogs(client, addresses, queries, fromBlock, toBlock, sleepFn, deadline);

  // The last chunk ends at anchor.number, whose hash is known; only intermediate chunk
  // boundaries need a hash lookup (saves a subrequest).
  const hash =
    toBlock === anchor.number
      ? anchor.hash
      : (
          await withRetry(
            () => rawRequest<{ hash: string }>(client, 'eth_getBlockByNumber', [numberToHex(toBlock), false]),
            sleepFn,
            deadline
          )
        ).hash;

  return { logs, hash };
}

/**
 * `conflict: true` means the cursor UPDATE matched zero rows: another writer (the tick's ingest() or a
 * concurrent /__ingest POST) already moved `last_block` off `fromBlock - 1`. The events and dirty
 * markers in the same batch still land; they are idempotent chain data. Callers treat it as a stall:
 * ingest() stops, /__ingest responds 409 stale.
 */
export interface WriteChunkResult {
  inserted: number;
  conflict: boolean;
}

/** A Transfer's `data`: one non-empty hex value (BigInt-parseable). */
const TRANSFER_DATA = /^0x[0-9a-fA-F]+$/;

/**
 * One `INSERT OR IGNORE INTO events` per tracked log, deduped by (tx_hash, log_index), classified as
 * live ingest classifies. Shared by writeChunk and the history backfill (history-backfill.ts) so
 * there is one write path for tracked-token logs. Logs of addresses not in `tokenByAddr` are
 * skipped; a malformed Transfer of a tracked token throws before any statement runs.
 */
export function eventStatements(
  db: D1Database,
  tokenByAddr: TokenByAddr,
  logs: readonly RawLog[]
): { statements: D1PreparedStatement[]; touchedTokenIds: Set<number> } {
  const seen = new Set<string>();
  const touchedTokenIds = new Set<number>();
  const statements: D1PreparedStatement[] = [];
  for (const log of logs) {
    const key = `${log.transactionHash}|${log.logIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const token = tokenByAddr.get(log.address.toLowerCase());
    if (!token) continue; // defensive: address filter should already restrict to known tokens
    // A tracked token's Transfer always carries a uint256 and three topics. Anything else (e.g. data
    // '0x', which BigInt() cannot parse) is rejected before any write, never skipped: skipping would
    // drop a ledger event while the cursor still advanced past it.
    if (!TRANSFER_DATA.test(log.data) || log.topics.length < 3) {
      throw new Error(`malformed Transfer log for tracked token ${log.address} (tx ${log.transactionHash}, logIndex ${log.logIndex})`);
    }
    touchedTokenIds.add(token.id);

    const from = topicToAddress(log.topics[1]);
    const to = topicToAddress(log.topics[2]);
    const kind = classify(from, to, token.treasuries, token.redemptions);
    const value = BigInt(log.data).toString();
    const block = Number(BigInt(log.blockNumber));
    const logIndex = Number(BigInt(log.logIndex));

    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO events
             (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(token.id, block, log.blockHash, log.transactionHash, logIndex, from, to, value, kind)
    );
  }
  return { statements, touchedTokenIds };
}

/**
 * Writes one fetched chunk to D1: dedupe by (transactionHash, logIndex), classify, INSERT OR IGNORE,
 * mark dirty tokens, and advance the cursor to (toBlock, toBlockHash), all in one db.batch so events
 * and cursor move atomically.
 *
 * The dedupe matters for the /__ingest relay (index.ts), whose client concatenates 2-4 raw query
 * results unmerged. INSERT OR IGNORE makes a replay over a written range a no-op.
 *
 * Cursor guard: the UPDATE has `WHERE id = 1 AND last_block = fromBlock - 1`. ingest() reads the cursor
 * once before its loop, so a relay POST could move it mid-run; a mismatch is a no-op (`conflict: true`)
 * instead of regressing the cursor.
 *
 * Dirty markers: one ingest_dirty row per token with a deduped log, stamped with the whole
 * [fromBlock, toBlock]. runTick's detector loop reads them to find what changed, whichever caller
 * ingested (see schema.sql). They share the batch, so on a cursor conflict they land with the events;
 * harmless, since the detectors recompute from `events` for the named range.
 *
 * Returns events actually inserted (fewer than the deduped count on a re-run) and `conflict`.
 */
export async function writeChunk(
  db: D1Database,
  tokenByAddr: TokenByAddr,
  logs: RawLog[],
  fromBlock: bigint,
  toBlock: bigint,
  toBlockHash: string
): Promise<WriteChunkResult> {
  const nowIso = new Date().toISOString();
  const expectedPrevBlock = Number(fromBlock - 1n);

  const { statements, touchedTokenIds } = eventStatements(db, tokenByAddr, logs);
  const eventStatementCount = statements.length;

  // Dirty markers, one per touched token, keyed on (token_id, from_block). DO UPDATE with MAX, not
  // OR IGNORE: two callers starting from the same stale cursor can compute different toBlock for the
  // same fromBlock (anchor.number advances; the cap binds near the tip), and the marker must cover the
  // widest chunk written. MAX also keeps replays independent of arrival order.
  for (const tokenId of touchedTokenIds) {
    statements.push(
      db
        .prepare(
          `INSERT INTO ingest_dirty (token_id, from_block, to_block) VALUES (?, ?, ?)
             ON CONFLICT(token_id, from_block) DO UPDATE SET to_block = MAX(to_block, excluded.to_block)`
        )
        .bind(tokenId, Number(fromBlock), Number(toBlock))
    );
  }
  const dirtyStatementCount = touchedTokenIds.size;

  statements.push(
    db
      .prepare('UPDATE cursors SET last_block = ?, last_block_hash = ?, updated_at = ? WHERE id = 1 AND last_block = ?')
      .bind(Number(toBlock), toBlockHash, nowIso, expectedPrevBlock)
  );

  const results = await db.batch(statements);
  let inserted = 0;
  for (let i = 0; i < eventStatementCount; i++) {
    inserted += results[i]?.meta?.changes ?? 0;
  }
  const cursorRowsChanged = results[eventStatementCount + dirtyStatementCount]?.meta?.changes ?? 0;
  return { inserted, conflict: cursorRowsChanged === 0 };
}

/**
 * Ingests Transfer events for all tracked tokens from the cursor up to `anchor`, in chunks of <=6000
 * blocks, writing events and advancing the cursor atomically per chunk. `client` must be the
 * non-batch logs client (`Clients.logs`).
 *
 * No `cursors` row: initializes the cursor at `anchor` without fetching events and returns
 * `{stalled: 'initialized'}`.
 *
 * If any RPC call in a chunk exhausts its retries or the `budgetMs` deadline passes, the run stops, the
 * cursor stays where earlier chunks left it, and `{stalled: <verbatim error message>}` is returned.
 * A stall, not a gap.
 *
 * `sleepFn` and `budgetMs` are injectable for tests; production never overrides them.
 */
export async function ingest(
  db: D1Database,
  client: PublicClient,
  tokenByAddr: TokenByAddr,
  anchor: AnchorPoint,
  sleepFn: SleepFn = sleep,
  budgetMs: number = WALL_TIME_BUDGET_MS
): Promise<IngestResult> {
  const nowIso = new Date().toISOString();
  const deadline = Date.now() + budgetMs;

  const cursorRow = await db
    .prepare('SELECT last_block, last_block_hash FROM cursors WHERE id = 1')
    .first<{ last_block: number; last_block_hash: string }>();

  if (!cursorRow) {
    await db.batch([
      db
        .prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
        .bind(Number(anchor.number), anchor.hash, nowIso),
      db
        .prepare('INSERT INTO ticks (ts, anchor_block, ok, note) VALUES (?, ?, 1, ?)')
        .bind(nowIso, Number(anchor.number), 'cursor initialized at anchor (baseline marker)'),
    ]);
    return { stalled: 'initialized' };
  }

  const startCursor = BigInt(cursorRow.last_block);
  let cursor = startCursor;
  const { addresses, queries } = buildChunkQueries(tokenByAddr);

  let inserted = 0;
  let chunks = 0;

  while (cursor < anchor.number) {
    const chunkFrom = cursor + 1n;
    const maxChunkTo = chunkFrom + MAX_CHUNK_BLOCKS - 1n;
    const chunkTo = maxChunkTo < anchor.number ? maxChunkTo : anchor.number;

    let chunk: ChunkFetch;
    try {
      chunk = await fetchChunk(client, addresses, queries, chunkFrom, chunkTo, anchor, sleepFn, deadline);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { stalled: message };
    }

    const writeResult = await writeChunk(db, tokenByAddr, chunk.logs, chunkFrom, chunkTo, chunk.hash);
    if (writeResult.conflict) {
      // A concurrent writer (e.g. a relay POST) moved the cursor past this loop's local `cursor`.
      // Stop rather than regress it; the next tick re-reads the cursor and resumes.
      return { stalled: 'cursor conflict (concurrent writer)' };
    }
    inserted += writeResult.inserted;

    cursor = chunkTo;
    chunks += 1;
  }

  return { from: startCursor + 1n, to: cursor, inserted, chunks };
}
