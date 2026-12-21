import { readControlEvents } from './control-read.js';
import { makeClients, resolveAnchors, type Clients } from './chain.js';
import { feedForToken } from './price-feeds.js';
import { takeSnapshots, type SnapshotToken, type SleepFn } from './snapshots.js';
import { ingest, writeChunk, buildChunkQueries, TRANSFER_TOPIC, ZERO_TOPIC, MAX_CHUNK_BLOCKS, topicToAddress, type TokenByAddr, type RawLog } from './ingest.js';
import { runR0, loadLatestSnapshotRows, r0WindowEventsStatement, LATEST_ROWS_BATCH, type EventRow, type R0Preloaded, type SnapshotRow } from './detect-r0.js';
import { runRules, type RuleEventInput, type RuleSnapshotInput, type RuleTokenMeta } from './detect-rules.js';
import { assessStall, rebaseline } from './gaps.js';
import { materializeTick, PARTIAL_SLACK_BLOCKS } from './materialize.js';
import { D1_IN_CLAUSE_BATCH, chunkArray } from './d1-batch.js';
import { handleBackfillNext, handleBackfillPost, rebuildBackfilledBuckets, reconcileBackfillQueue } from './history-backfill.js';
import { blockInRange, isValidRawLogShape, jsonResponse } from './relay-http.js';
import { maybeFreezeWeeklyReport } from './report-week.js';
import { runHistoryPass, historyNote } from './history-proof.js';
import { deadman, dailyLiveness, fitAlert, flushAlerts, queueAlert, sendTestAlert, ALERT_DEDUPE_WINDOW_MS } from './alerts.js';
import { checkRobinhoodList } from './robinhood-list.js';
import { recordTickStatus } from './status-daily.js';
import { dispatchRelay, parseRelayWorkflow } from './relay-dispatch.js';
import { acquireDetectorLock, releaseDetectorLock } from './detector-lock.js';
import { seedTokens, REGISTRY, PLATFORM_TREASURY_ADDRESSES } from './registry.gen.js';
import type { Env } from './env.js';
import { COLLECTOR_ERROR, OPERATIONAL, REBASELINE } from './incident-types.js';

/**
 * Scheduled tick orchestration. Tick order:
 *
 *   resolveAnchors -> seedTokens -> takeSnapshots (pinning slack, immediately after anchors)
 *   -> ingest lag guard (TICK_INGEST_LAG_CEILING_BLOCKS): skips ingest, not the rest of the tick,
 *      when the cursor already lags the anchor past the ceiling
 *   -> ingest (or the guard's skip marker) -> R0 per token with new data this tick
 *   -> R1-R5 (runRules, same token set)
 *   -> assessStall/rebaseline bookkeeping (after the detectors; only when ingest reports a genuine stall)
 *   -> alert composition (new integrity_incidents, new needs_review anomalies)
 *   -> once-a-day Robinhood official token list check (cron only) -> deadman
 *   -> flushAlerts -> ticks row (carrying this tick's instrumentation)
 *   -> the /status page's daily counters (status-daily.ts), written last.
 *
 * `runTick` takes an already-constructed `Clients` pair so tests can drive it against a mocked chain
 * client (test/tick.test.ts, test/firedrill.test.ts). The `scheduled` default export below is the
 * production wrapper: it derives `nowIso` from the event's `scheduledTime` (never `Date.now()`;
 * the snapshot staleness gate depends on it) and builds the real `Clients` via `makeClients(env)`.
 *
 * Exception safety: every stage after `resolveAnchors`, including the final `ticks` INSERT, runs
 * inside one top-level `try/catch`. D1 disconnects make an uncaught throw a real risk, and it would
 * risk a retry storm and leave no `ticks` row for this invocation, which breaks `assessStall`'s
 * "read the latest `ticks` row" mechanism (a missing row is not the same as an `ok=0` row). The
 * catch records a failed `ticks` row with a truthful note and returns `{ok:false}`; that recording
 * has its own `try/catch`, since a D1 failure while recording a D1 failure must not throw either.
 * `scheduled()` adds an outer backstop around `await runTick(...)`.
 */

export interface TickResult {
  ok: boolean;
  anchorBlock: number | null;
  note: string;
  durationMs: number;
  subrequests: number;
  rowsWritten: number;
}

export interface TokenMeta {
  id: number;
  address: string;
  decimals: number;
  emission: string;
  treasuries: readonly string[];
  /** Disjoint redemption/burn-origin address set, straight off REGISTRY's own
   * `redemptions` field. */
  redemptions: readonly string[];
}

/**
 * Sized for the Free plan (50 subrequests, 10 ms CPU per invocation); the account is on Workers Paid
 * now, and the cap stays as a bound on Alchemy calls and tick time. Baselining all 192 registry
 * tokens in one tick measured 641 subrequests via the pinned batch transport, so the off-hour "needs
 * baseline" pass is capped at this many tokens per tick (`takeSnapshots`' `bootstrapCap`): 2 getBlock
 * anchor reads plus a few batched Alchemy calls. Full coverage takes ceil(192/40)=5 ticks, about 50
 * minutes after deploy. The hourly path (tokens that already have a baseline) is not capped: measured
 * ~10 subrequests for all 192 on a clean run, an upper bound only for the clean case. An error-bearing
 * run measured 114 subrequests for a 40-token slice before the `retryCount:0` pinned client (see
 * `bootstrapCap` in snapshots.ts and `PINNED_BATCH` in chain.ts).
 */
const BOOTSTRAP_BATCH_TOKENS = 40;

/**
 * Detector-loop token budget. The `ingest_dirty` watermark always advances to the max id read this
 * tick; `dirty_deferred` (schema.sql) holds the tokens the detector loop has not examined yet, and
 * deferred tokens are picked first. 24 tokens per tick is a D1 statement budget: measured against the
 * 192-token `REGISTRY` in steady state, cost ≈ 216 + 5.8·N statements (N=5 -> 244, N=10 -> 274,
 * N=30 -> 389; the ~216 floor is gone, see `tokens.last_snapshot_ts` in schema.sql). Wall time was
 * 1.1-5.4 s, so only statement count binds. The ceiling is ~1,000 D1 binding calls per invocation.
 */
export const DIRTY_TOKENS_PER_TICK = 24;

/**
 * Bounds how many new `ingest_dirty` rows a tick reads (`ORDER BY id ASC LIMIT`). The bounded read
 * is what makes advancing the watermark to the max id read safe: a huge backlog just takes more
 * ticks to drain. 48 covers the busy-profile arrival rate (~37 rows/tick at 4.4 ticks/h) with margin;
 * the read is one indexed `id > ? ORDER BY id LIMIT ?`, so there is no statement-cost reason to
 * lower it.
 */
export const DIRTY_ROWS_PER_TICK = 48;

/**
 * Cap on the stale-refresh bucket. After a multi-hour tick gap every token's snapshot ages past
 * `HOURLY_STALE_MS` at once; each token refreshed lands in `activeTokenIds` (the
 * `balance_snapshots WHERE ts = ?` read in step 6) and feeds the same per-token detector loop as
 * `DIRTY_TOKENS_PER_TICK`, at the same ~5.8 statements per token. Passed to `takeSnapshots` as
 * `staleRefreshCap`, a per-call cap, so the 2-chunk `D1_IN_CLAUSE_BATCH` split allows up to 2x per
 * tick (see that param in snapshots.ts).
 *
 * 33 gives full hourly coverage of the registry: 194 tokens / ~6 ticks per hour at the 10-minute
 * cadence needs a cap >= ceil(194/6) = 33. Worst case with both caps saturated in one tick:
 * 2 + 24·5.8 + (33·2)·5.8 ≈ 524 statements, about half the ~1,000 ceiling and under
 * `DETECTOR_LOOP_MAX_D1_STATEMENTS` (700), which stays as the backstop. A mostly quiet tick behaves
 * like one pool of 24 + 33 = 57 tokens: 2 + 5.8·57 ≈ 333.
 */
const STALE_REFRESH_CAP_TOKENS = 33;

/**
 * `ingest_dirty` watermark name for the detector loop (step 6). The other registered consumer is
 * materialize.ts's `MATERIALIZER_CONSUMER`; see schema.sql's dirty_watermarks doc comment.
 */
const DIRTY_WATERMARK_CONSUMER = 'detectors';

/**
 * Per-tick cleanup batch size for `ingest_dirty` rows that every consumer's watermark has passed
 * (never one unbounded DELETE). Well above any realistic per-tick backlog, but it bounds the case
 * of a long-stalled consumer catching up in one jump.
 */
const DIRTY_CLEANUP_BATCH_LIMIT = 1000;

/**
 * More than this many alertable incidents of the same type in one tick collapse to a single summary
 * alert (see `composeTickAlerts`). A mass registry update touches tens to hundreds of tokens; 10
 * separates a handful of individually actionable incidents from one bulk event.
 */
const MASS_INCIDENT_ALERT_THRESHOLD = 10;

/**
 * In-loop budget guard for the detector loop (step 6), checked before each token. When either ceiling
 * is hit the loop stops cleanly (no throw) and every not-yet-reached token is deferred, like one that
 * lost the `DIRTY_TOKENS_PER_TICK` contest.
 *
 * This bounds only the detector loop. Step 6b (`materializeTick`) runs after it and is covered by
 * `PRE_MATERIALIZE_MAX_D1_STATEMENTS`; the detector loop is cut first under load by design. Step 6b
 * measured up to ~658 statements on the worst realistic tick (a full-registry refresh set after a
 * rebaseline), and steps 7-11 add ~199 statements when a gap is declared the same tick, ~60 otherwise.
 *
 * 700 is a statement budget for this loop's own share, not a total-tick ceiling. The real ceiling is
 * ~1,000 D1 binding calls per invocation; `.prepare()` counts statements, not round trips (see
 * `withD1Counting`), and a `db.batch()` of N statements is one round trip. The worst realistic tick
 * measured ~1,420 statements (~1,620 with a gap) but only ~130 binding calls, at ~2.1 s wall. 45_000 ms
 * keeps margin under the 60 s wall-clock target; it is a backstop, not the expected trigger.
 *
 * Since `runDetectorLoop` reads in bulk, an R0-pending-only token costs 2 statements (its window
 * event read inside one `db.batch()` and its pending clear) plus one snapshot read per 100 tokens,
 * down from 5 statements in 4 sequential round trips; the per-token figures above (~5.8) predate it.
 */
const DETECTOR_LOOP_MAX_D1_STATEMENTS = 700;
const DETECTOR_LOOP_MAX_WALL_MS = 45_000;

/**
 * Budget check immediately before step 6b (`materializeTick`). Skipping materialization for a tick
 * is safe: its watermark does not advance when it does not run, so the next tick picks up the same
 * `ingest_dirty` range (the same property the `try`/`catch` around that call relies on).
 *
 * Sized to trip only on a pathological tick. The worst modeled tick (rebaseline-triggered
 * full-registry refresh, both dirty caps saturated, the detector loop's 700 guard tripped) reaches
 * ~762 statements by this point; steady state is ~333; the largest tick ever measured is 811 (a
 * one-time bootstrap pass). 2_000 leaves over 2.5x margin. It is not a binding-call safety measure
 * (batching protects that ceiling); it exists so a skip is legible and rare.
 */
export const PRE_MATERIALIZE_MAX_D1_STATEMENTS = 2_000;

/**
 * Pure predicate for the step 6b budget check, exported for direct testing. `>=`, not `>`: the
 * ceiling may be reached but not exceeded before step 6b runs, matching the detector loop's `>=`.
 */
export function shouldSkipMaterialize(statements: number): boolean {
  return statements >= PRE_MATERIALIZE_MAX_D1_STATEMENTS;
}

/**
 * Uniform ingest lag guard. A catch-up ingest over a huge cursor lag can blow the tick's CPU or
 * wall-clock budget (Cloudflare 1102, surfaced as an HTML 503). Living in `runTick`, it protects every
 * tick source: the cron, the relay's `--tick` POST and any manual `/__tick` trigger.
 *
 * It is deliberately below gaps.ts's `STALL_GAP_CEILING_BLOCKS` (1,500,000). It only refuses to run
 * a monster catch-up; resolving a sustained large lag stays with `assessStall` (step 7), which
 * declares a gap and rebaselines once the lag crosses its own larger ceiling.
 *
 * The skip branch marks the tick `ok=false` although the skip is a healthy decision. `assessStall`
 * only compares cursor-vs-anchor distance when the latest `ticks` row has `ok=0`; `ok=1` short-circuits
 * it to `'ok'` because every other `ok=1` tick has a cursor caught up to its anchor. Recording the
 * skip as `ok=1` would make gaps.ts's escalation unreachable however large the lag grew. `ticks.ok`
 * has one reader (`assessStall`); `deadman` ignores it and `composeTickAlerts` never reads it.
 *
 * 1_000_000 keeps a ~500,000-block margin under gaps.ts's ceiling.
 */
const TICK_INGEST_LAG_CEILING_BLOCKS = 1_000_000;

/**
 * How far the cursor may trail the anchor while the cron tick leaves ingestion to the dispatched
 * relay. A relay that is dispatched but never delivers (workflow failing, runner outage) would
 * otherwise leave nothing ingesting. Beyond this lag the tick tries its own ingest again, as it does
 * without a relay. Same width as `PARTIAL_SLACK_BLOCKS`: the point where published ledger coverage
 * degrades anyway; a healthy relay keeps the cursor within a few thousand blocks of the anchor.
 */
export const RELAY_DELEGATED_MAX_LAG_BLOCKS = PARTIAL_SLACK_BLOCKS;

/** The dispatch-failure alerts repeat at most this often: the token lasts a year, one nudge a day is enough. */
const RELAY_AUTH_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Composes per-tick token metadata from `seedTokens`' address->id map plus `REGISTRY`'s per-entry
 * fields (the composition `TokenByAddr` in ingest.ts and `SnapshotToken` in snapshots.ts expect).
 */
function composeTokenMeta(tokenIdByAddr: Map<string, number>): TokenMeta[] {
  const out: TokenMeta[] = [];
  for (const entry of REGISTRY) {
    const addr = entry.address.toLowerCase();
    const id = tokenIdByAddr.get(addr);
    if (id === undefined) continue; // defensive: seedTokens should have seeded every REGISTRY entry
    out.push({ id, address: addr, decimals: entry.decimals, emission: entry.emission, treasuries: entry.treasuries, redemptions: entry.redemptions });
  }
  return out;
}

/**
 * Registry seeding guard. `seedTokens` upserts all `REGISTRY.length` rows per call, and `REGISTRY` is
 * compiled in, so repeating it is waste: re-seeding on every `runTick` and `/__ingest*` request
 * burned D1's free-tier 100k rows/day write budget in a day (63,091 upsert calls, 63,313 rows).
 *
 * `tokensSeeded` is a per-isolate flag. The first caller in an isolate runs the real `seedTokens`;
 * later calls read the map with a plain `SELECT`, unless it comes up short of `REGISTRY.length` (a
 * new `REGISTRY` entry from a redeploy), in which case it seeds again. A new isolate re-seeds once
 * (192 writes). `runTick` and `buildTokenByAddr` call `ensureTokenIdByAddr`, never `seedTokens`.
 */
let tokensSeeded = false;

/** Test-only: resets the seeded flag so a test can exercise (or assert the skip of) `seedTokens`'
 * write path against a fresh DB. */
export function __resetTokensSeededForTests(): void {
  tokensSeeded = false;
}

/** Test-only: reads the seeded flag, so a test can assert that a failed `seedTokens` leaves it unset. */
export function __isTokensSeededForTests(): boolean {
  return tokensSeeded;
}

/** Plain, read-only address->id lookup — no write, unlike `seedTokens` itself. */
async function readTokenIdByAddr(db: D1Database): Promise<Map<string, number>> {
  const results = (await db.prepare('SELECT id, address FROM tokens').all<{ id: number; address: string }>()).results ?? [];
  const map = new Map<string, number>();
  for (const row of results) map.set(row.address.toLowerCase(), row.id);
  return map;
}

interface StoredAddressSets {
  treasury_addresses: string;
  redemption_addresses: string | null;
}

/** Order-independent set comparison over the JSON-array columns `seedTokens` writes — a
 * mere reordering of the same addresses (unlikely from this codebase's own generator, but not
 * guaranteed by any contract) must never be mistaken for a genuine change. */
function addressSetChanged(oldJson: string | null, newAddrs: readonly string[]): boolean {
  const oldSorted = JSON.stringify([...(oldJson ? (JSON.parse(oldJson) as string[]) : [])].sort());
  const newSorted = JSON.stringify([...newAddrs].sort());
  return oldSorted !== newSorted;
}

/**
 * Opens a `rebaseline` `integrity_incidents` row for every token whose
 * `treasury_addresses`/`redemption_addresses` just changed under the seed UPSERT. It reuses the shape
 * gaps.ts's `rebaseline` writes, so snapshots.ts's "unresolved rebaseline incident forces the next
 * snapshot to be a fresh is_baseline=1 row" detection needs no change. Without it R0 would reconcile
 * across a semantic discontinuity (a changed treasury set means the next balance is not comparable
 * to the previous one), as with the false GME 8168/8169 pair.
 *
 * `priorByAddr` is the address sets read before the UPSERT, the only way to detect a change. A
 * brand-new token has no prior era and is skipped.
 *
 * One incident is written per changed token, since snapshots.ts resolves per token; the alert is
 * coalesced in `composeTickAlerts`.
 */
export async function rebaselineOnRegistryChanges(
  db: D1Database,
  priorByAddr: ReadonlyMap<string, StoredAddressSets>,
  tokenIdByAddr: ReadonlyMap<string, number>,
  nowIso: string
): Promise<number> {
  const statements: D1PreparedStatement[] = [];
  for (const entry of REGISTRY) {
    const addr = entry.address.toLowerCase();
    const prior = priorByAddr.get(addr);
    if (!prior) continue; // brand-new token — no prior era to invalidate

    const treasuryChanged = addressSetChanged(prior.treasury_addresses, entry.treasuries);
    const redemptionChanged = addressSetChanged(prior.redemption_addresses, entry.redemptions);
    if (!treasuryChanged && !redemptionChanged) continue;

    const tokenId = tokenIdByAddr.get(addr);
    if (tokenId === undefined) continue; // defensive: seedTokens should have seeded every REGISTRY entry

    const changedWhat = [treasuryChanged ? 'treasury' : null, redemptionChanged ? 'redemption' : null].filter(Boolean).join('+');
    statements.push(
      db
        .prepare(`INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (?, ?, '${REBASELINE}', ?, 0)`)
        .bind(tokenId, nowIso, `registry ${changedWhat} address set changed (ticker=${entry.ticker})`)
    );
  }

  if (statements.length > 0) await db.batch(statements);
  return statements.length;
}

/** `collector_meta` key of the hash of the registry `seedTokens` last wrote (schema.sql). */
export const REGISTRY_HASH_KEY = 'registry_hash';

/** Part of the hashed text: change it when `seedTokens` starts writing different columns, so the
 * first isolate after that deploy re-seeds even though the registry itself did not change. */
const REGISTRY_SEED_VERSION = 'seedTokens:address,ticker,decimals,emission,treasuries,redemptions';

/**
 * SHA-256 (hex) of everything `seedTokens` writes for each registry entry, in registry order. Equal
 * hashes mean a re-seed would rewrite every row with the values it already holds and
 * `rebaselineOnRegistryChanges` would find no changed address set. The registry is a parameter only
 * for tests.
 */
export async function compiledRegistryHash(registry: typeof REGISTRY = REGISTRY): Promise<string> {
  const canonical = JSON.stringify([
    REGISTRY_SEED_VERSION,
    registry.map((e) => [e.address, e.ticker, e.decimals, e.emission, e.treasuries, e.redemptions]),
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The stored hash, or null when there is none or `collector_meta` does not exist yet (never throws). */
async function readStoredRegistryHash(db: D1Database): Promise<string | null> {
  try {
    const row = await db.prepare('SELECT value FROM collector_meta WHERE key = ?').bind(REGISTRY_HASH_KEY).first<{ value: string }>();
    return row?.value ?? null;
  } catch (e) {
    console.warn('registry hash unavailable, seeding as before:', e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** Never throws: without the stored hash the next cold isolate simply seeds again. */
async function storeRegistryHash(db: D1Database, hash: string): Promise<void> {
  try {
    await db
      .prepare('INSERT INTO collector_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(REGISTRY_HASH_KEY, hash)
      .run();
  } catch (e) {
    console.warn('registry hash not stored, the next cold isolate re-seeds:', e instanceof Error ? e.message : String(e));
  }
}

/**
 * Gated replacement for calling `seedTokens(db)` directly; see `tokensSeeded`.
 *
 * Cold-isolate skip: re-seeding when the database already holds the compiled registry costs ~196
 * statements (every token row rewritten) against the tick's budget. When the stored `registry_hash`
 * equals `compiledRegistryHash()` and every registry address has a row, it reads the id map
 * instead. Any registry change changes the hash, so the real seed and `rebaselineOnRegistryChanges`
 * run; so do a first run (no stored hash), a short `tokens` table and a database without
 * `collector_meta`. The hash is stored only after the seed and the rebaseline pass have both
 * completed.
 *
 * `nowIso` is used only on the real-seed path, for the `rebaseline` incidents
 * `rebaselineOnRegistryChanges` may open. `runTick` passes its own tick `nowIso`, so a registry
 * change caught on the first tick after a deploy gets `opened_at = nowIso` and that tick's
 * `composeTickAlerts` (scoped to `opened_at = nowIso`) alerts on it. `buildTokenByAddr`'s callers (the
 * `/__ingest` handlers, a rare fallback) have no tick and pass wall-clock time: the incident still
 * opens and R0's era restart still works, but its alert may not land on any single tick's query.
 */
async function ensureTokenIdByAddr(db: D1Database, nowIso: string): Promise<Map<string, number>> {
  if (tokensSeeded) {
    const map = await readTokenIdByAddr(db);
    if (map.size >= REGISTRY.length) return map;
    // Bootstrap/edge fallback: short of the full registry despite the flag — fall through to a
    // real seed below rather than silently operating on a partial token set.
  }

  const registryHash = await compiledRegistryHash();
  if ((await readStoredRegistryHash(db)) === registryHash) {
    const map = await readTokenIdByAddr(db);
    if (REGISTRY.every((e) => map.has(e.address.toLowerCase()))) {
      tokensSeeded = true;
      return map;
    }
  }

  // Snapshot every already-known token's CURRENT address sets before seedTokens'
  // UPSERT (below) overwrites them — see rebaselineOnRegistryChanges' own doc comment. A plain
  // `.prepare().all()` read, not a `.batch()` call, so it does not disturb any existing test that
  // counts `db.batch()` invocations against seedTokens' own upsert batch being the first one.
  const priorRows =
    (await db.prepare('SELECT address, treasury_addresses, redemption_addresses FROM tokens').all<{
      address: string;
      treasury_addresses: string;
      redemption_addresses: string | null;
    }>()).results ?? [];
  const priorByAddr = new Map<string, StoredAddressSets>();
  for (const row of priorRows) priorByAddr.set(row.address.toLowerCase(), row);

  const map = await seedTokens(db);
  tokensSeeded = true;

  await rebaselineOnRegistryChanges(db, priorByAddr, map, nowIso);
  await storeRegistryHash(db, registryHash);

  return map;
}

/**
 * Builds the `TokenByAddr` map `ingest()`/`writeChunk` expect, from the same sources as
 * `composeTokenMeta`, for the `/__ingest` relay endpoints (GET `/__ingest/next`, POST `/__ingest`).
 * Goes through `ensureTokenIdByAddr` since this is the hottest of the two call paths (every
 * `/__ingest*` request). `nowIso` is the caller's wall-clock time; see `ensureTokenIdByAddr`.
 */
async function buildTokenByAddr(db: D1Database, nowIso: string): Promise<TokenByAddr> {
  const tokenIdByAddr = await ensureTokenIdByAddr(db, nowIso);
  const tokenByAddr: TokenByAddr = new Map();
  for (const entry of REGISTRY) {
    const addr = entry.address.toLowerCase();
    const id = tokenIdByAddr.get(addr);
    if (id === undefined) continue; // defensive: seedTokens should have seeded every REGISTRY entry
    tokenByAddr.set(addr, { id, treasuries: entry.treasuries, redemptions: entry.redemptions });
  }
  return tokenByAddr;
}

/** Counters of the ticks currently inside `withFetchCounting`, and the fetch to restore once the last one ends. */
const fetchCounters = new Set<{ count: number }>();
let fetchBeforeCounting: typeof fetch | null = null;

/**
 * Counts calls to the global fetch while the callback runs, to measure the tick's subrequests: viem's
 * http transport and `flushAlerts`' Telegram POST both use it. D1 calls are not counted: D1 bindings
 * are not implemented over `fetch`.
 *
 * Ticks overlap inside one isolate, so the wrapper is installed by the first caller and removed by
 * the last, whatever order they finish in; each caller restoring what it captured would leave a
 * stale wrapper behind. A fetch made while two ticks overlap counts toward both, since the global
 * does not say which tick made it.
 */
export async function withFetchCounting<T>(fn: (getCount: () => number) => Promise<T>): Promise<T> {
  const counter = { count: 0 };
  if (fetchCounters.size === 0) {
    const base = globalThis.fetch;
    fetchBeforeCounting = base;
    globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
      for (const c of fetchCounters) c.count += 1;
      return base(...args);
    }) as typeof fetch;
  }
  fetchCounters.add(counter);
  try {
    return await fn(() => counter.count);
  } finally {
    fetchCounters.delete(counter);
    if (fetchCounters.size === 0 && fetchBeforeCounting) {
      globalThis.fetch = fetchBeforeCounting;
      fetchBeforeCounting = null;
    }
  }
}

/**
 * Counts D1 statements this tick `.prepare()`s, the metric the incidents were measured against (ticks
 * with 134-145 tokens emitted 500+ statements); `withFetchCounting` does not cover D1. A thin `Proxy`
 * that intercepts only `prepare`, since it runs on every production tick.
 *
 * Counting at `.prepare()` alone is deliberate: every `.batch()` is built from statements that each
 * came from `db.prepare(...)`, so counting `.batch()` too would double-count. A `.batch()` of N
 * counts as N, matching "SQL statements executed" (CPU/wall cost), not binding round trips; the
 * binding-call ceiling is what blew the free tier in production (see `DIRTY_TOKENS_PER_TICK`).
 */
function withD1Counting(db: D1Database): { db: D1Database; getCount: () => number } {
  let count = 0;
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === 'prepare' && typeof value === 'function') {
        return (...args: unknown[]) => {
          count += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db: wrapped, getCount: () => count };
}

async function countRows(db: D1Database, sql: string, params: unknown[]): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...params)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Best-effort: recording a failure must never itself throw (a D1 hiccup could be why we're
 * recording a failure in the first place). */
async function tryRun(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch {
    /* swallow — see call sites' comments */
  }
}

/**
 * The one shared "this tick could not complete" write: a `ticks` row (ok=0), then `deadman`, then
 * `flushAlerts`, in that order, each best-effort (`tryRun`). Every failure exit path calls it,
 * including `runTick`'s steps-2-11 catch: a persistent failure is exactly when `deadman`'s freshness
 * alert must fire and `flushAlerts` must drain what the tick already queued.
 *
 * `anchorBlock`/`durationMs`/`subrequests`/`rowsWritten` are `null` when the caller does not have
 * that figure yet (e.g. `makeClients` failing before any anchor was resolved); the schema allows NULL.
 */
async function recordTickFailure(
  db: D1Database,
  env: Env,
  nowIso: string,
  note: string,
  fields: { anchorBlock?: number | null; durationMs?: number | null; subrequests?: number | null; rowsWritten?: number | null } = {}
): Promise<void> {
  await tryRun(() =>
    db
      .prepare('INSERT INTO ticks (ts, anchor_block, ok, duration_ms, subrequests, rows_written, note) VALUES (?, ?, 0, ?, ?, ?, ?)')
      .bind(nowIso, fields.anchorBlock ?? null, fields.durationMs ?? null, fields.subrequests ?? null, fields.rowsWritten ?? null, note)
      .run()
  );
  // The /status page's daily counters (status-daily.ts; never throws).
  await recordTickStatus(db, nowIso, 'incomplete');
  await tryRun(() => deadman(db, nowIso));
  await tryRun(() => dailyLiveness(db, nowIso));
  await tryRun(() => flushAlerts(db, env, nowIso));
}

/**
 * Composes and writes this tick's `alerts_outbox` rows from newly opened `integrity_incidents`,
 * `needs_review` anomalies, and R1/R3 anomalies (`detected`, queued as `info`, sent silently; see
 * alerts.ts alertLevel), all with `opened_at = nowIso`. Three coalescing rules:
 *
 * (a) An incident already `resolved = 1` when read is never alerted, e.g. a `collector_error`
 *     incident auto-resolved by this tick's own later `takeSnapshots` success (snapshots.ts).
 *
 * (b) At most one alert per (type, token) per rolling `ALERT_DEDUPE_WINDOW_MS` (1 hour); type is the
 *     incident's `type` or the anomaly's `rule` (R1-R5). One bulk read (`idx_alerts_outbox_ts`) of
 *     every alert queued in the window, delivered or not, feeds an in-memory filter. The read must
 *     not be scoped to `delivered = 0`: `flushAlerts` can deliver an alert in the same tick it was
 *     queued, and an ongoing condition would then re-alert every tick. One `queueAlert` call per
 *     candidate would cost one sequential D1 round trip per token. Survivors are written in one
 *     batched INSERT carrying `alert_type`/`token_id` for later ticks' reads.
 *
 * (c) More than `MASS_INCIDENT_ALERT_THRESHOLD` alertable incidents of the same `type` in one tick
 *     (e.g. `rebaselineOnRegistryChanges` opening one `rebaseline` per token on a bulk registry
 *     redeploy) collapse to one summary alert (`token_id=null`, cause from massIncidentMessage).
 *     The `integrity_incidents` rows stay one per token (snapshots.ts resolves per token);
 *     only the alert is coalesced.
 *
 * (d) A `collector_error` is alerted only once it has stayed open COLLECTOR_ERROR_ALERT_AFTER_MS
 *     (75 min), by whichever tick first sees it that old: by then the token's hourly read has come
 *     round again and failed, or not happened. Snapshot reads rotate across ticks, so the next read
 *     can come 13 s later (the relay's tick) or only in the next hourly slot; in production every
 *     collector_error of 11-08..11-17 resolved within 60 min and none would have reached Telegram
 *     (2026-11-17: no alert for one failed read). Each incident is alerted once, also when a
 *     chain-wide summary (token_id NULL) covered it, so a long outage does not re-alert hourly; the
 *     lookback (COLLECTOR_ERROR_ALERT_LOOKBACK_MS, indexed on opened_at) bounds the read.
 *
 * `incidentsOpened` is the count of still-unresolved incidents opened this tick (after rule (a)),
 * collector errors included although rule (d) alerts them later.
 * `incidentAlertsQueued`/`reviewAlertsQueued`/`infoAlertsQueued` are the rows written after rules
 * (b) and (c), so `incidentAlertsQueued` can be 1 when dozens of incidents opened.
 */
/** The address an R2 explanation names: where a mint went (`to=`) or a burn came from (`from=`). */
const R2_ADDRESS = /\b(to|from)=(0x[0-9a-fA-F]{40})\b/;

export interface R2AddressGroup {
  direction: 'to' | 'from';
  address: string;
  anomalies: number;
  tokens: number;
  firstBlock: number;
}

/**
 * This tick's R2 anomalies grouped by the address they name. Several anomalies about one address
 * are one thing to review (one newly named emission address can produce one per mint on
 * ~100 tokens), so a group of two or more gets one alert; a single anomaly keeps the per-token alert.
 * Pure, exported for testing.
 */
export function groupR2ByAddress(
  anomalies: readonly { token_id: number; rule: string; explanation: string; window_from_block?: number }[]
): { groups: R2AddressGroup[]; single: typeof anomalies } {
  const byKey = new Map<string, { direction: 'to' | 'from'; address: string; rows: (typeof anomalies)[number][] }>();
  const single: (typeof anomalies)[number][] = [];
  for (const an of anomalies) {
    const m = an.rule === 'R2' ? R2_ADDRESS.exec(an.explanation) : null;
    if (!m) {
      single.push(an);
      continue;
    }
    const key = `${m[1]}:${m[2]!.toLowerCase()}`;
    const g = byKey.get(key) ?? { direction: m[1] as 'to' | 'from', address: m[2]!.toLowerCase(), rows: [] };
    g.rows.push(an);
    byKey.set(key, g);
  }
  const groups: R2AddressGroup[] = [];
  for (const g of byKey.values()) {
    if (g.rows.length < 2) {
      single.push(...g.rows);
      continue;
    }
    groups.push({
      direction: g.direction,
      address: g.address,
      anomalies: g.rows.length,
      tokens: new Set(g.rows.map((r) => r.token_id)).size,
      firstBlock: Math.min(...g.rows.map((r) => r.window_from_block ?? Number.MAX_SAFE_INTEGER)),
    });
  }
  return { groups, single };
}

/** The one alert for an R2 address group; its dedupe key is (`R2:<address>`, null). */
export function r2GroupMessage(g: R2AddressGroup): string {
  const what = g.direction === 'to' ? 'mints outside the known emission set went to' : 'burns outside the known emission/redemption set came from';
  const first = g.firstBlock === Number.MAX_SAFE_INTEGER ? '' : `, the first at block ${g.firstBlock}`;
  return (
    `unexplained anomalies (rule R2) need review: ${g.anomalies} ${what} ${g.address}, on ${g.tokens} token${g.tokens === 1 ? '' : 's'} this tick${first}. ` +
    `One address across tokens may be a new issuer address: check who mints to it before adding it to the registry.`
  );
}

/**
 * The chain-wide summary for a burst of one incident type. The cause comes from the incidents
 * themselves (a rebaseline's `details` names a registry change or a declared gap); a type with no
 * stated cause says none rather than guessing.
 */
function massIncidentMessage(type: string, incs: readonly { details: string }[]): string {
  const n = incs.length;
  if (OPERATIONAL.includes(type)) return `collector read failed (${type}) on ${n} tokens${stillOpen(type)}`;
  if (type !== REBASELINE) return `unexplained integrity incident (${type}) on ${n} tokens`;
  const causes = new Set<string>();
  for (const { details } of incs) {
    if (details.startsWith('registry ')) causes.add('registry change');
    else if (details.startsWith('gap ')) causes.add('declared ledger gap');
    else causes.add('other cause');
  }
  return `${type} on ${n} tokens: ${[...causes].join(' and ')}`;
}

/** Rule (d): how long a collector_error stays open before it is alerted, an hourly read cycle and a tick. */
const COLLECTOR_ERROR_ALERT_AFTER_MS = 75 * 60 * 1000;
/** How far back rule (d) looks for collector errors still waiting for their alert. */
const COLLECTOR_ERROR_ALERT_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** Rule (d)'s alerts say why they come late. */
function stillOpen(type: string): string {
  return type === COLLECTOR_ERROR ? `, still open after ${COLLECTOR_ERROR_ALERT_AFTER_MS / 60_000} minutes` : '';
}

export async function composeTickAlerts(
  db: D1Database,
  nowIso: string
): Promise<{ incidentsOpened: number; incidentAlertsQueued: number; reviewAlertsQueued: number; infoAlertsQueued: number }> {
  const newIncidents =
    (
      await db
        .prepare(
          'SELECT i.token_id, i.type, i.details, t.ticker FROM integrity_incidents i LEFT JOIN tokens t ON t.id = i.token_id WHERE i.opened_at = ? AND i.resolved = 0'
        )
        .bind(nowIso)
        .all<{ token_id: number | null; type: string; details: string; ticker: string | null }>()
    ).results ?? [];

  // Rule (d): collector errors open for COLLECTOR_ERROR_ALERT_AFTER_MS and not yet alerted, alone or in a summary.
  const lookbackIso = new Date(Date.parse(nowIso) - COLLECTOR_ERROR_ALERT_LOOKBACK_MS).toISOString();
  const alertAfterIso = new Date(Date.parse(nowIso) - COLLECTOR_ERROR_ALERT_AFTER_MS).toISOString();
  const lateCollectorErrors =
    (
      await db
        .prepare(
          `SELECT i.token_id, i.type, i.details, t.ticker FROM integrity_incidents i LEFT JOIN tokens t ON t.id = i.token_id
           WHERE i.opened_at >= ? AND i.opened_at <= ? AND i.type = ? AND i.resolved = 0
             AND NOT EXISTS (SELECT 1 FROM alerts_outbox a WHERE a.ts >= i.opened_at AND a.alert_type = i.type
                               AND (a.token_id IS i.token_id OR a.token_id IS NULL))`
        )
        .bind(lookbackIso, alertAfterIso, COLLECTOR_ERROR)
        .all<{ token_id: number | null; type: string; details: string; ticker: string | null }>()
    ).results ?? [];

  // R1 and R3 stay `detected` (no review queue) but are worth seeing: sent as info, silently. One
  // read for both kinds.
  const newAnomalies =
    (
      await db
        .prepare(
          `SELECT token_id, rule, state, explanation, window_from_block FROM anomalies
           WHERE opened_at = ? AND (state = 'needs_review' OR (state = 'detected' AND rule IN ('R1', 'R3')))`
        )
        .bind(nowIso)
        .all<{ token_id: number; rule: string; state: string; explanation: string; window_from_block: number }>()
    ).results ?? [];
  const newReviewAnomalies = newAnomalies.filter((an) => an.state === 'needs_review');
  const newInfoAnomalies = newAnomalies.filter((an) => an.state === 'detected');

  const dedupeCutoff = new Date(Date.parse(nowIso) - ALERT_DEDUPE_WINDOW_MS).toISOString();
  const recentAlerts =
    (
      await db
        .prepare('SELECT alert_type, token_id FROM alerts_outbox WHERE ts >= ?')
        .bind(dedupeCutoff)
        .all<{ alert_type: string | null; token_id: number | null }>()
    ).results ?? [];
  const recentAlertKeys = new Set(recentAlerts.map((r) => `${r.alert_type}:${r.token_id}`));

  const alertableIncidents = [...newIncidents.filter((inc) => inc.type !== COLLECTOR_ERROR), ...lateCollectorErrors];
  const incidentsToAlert = alertableIncidents.filter((inc) => !recentAlertKeys.has(`${inc.type}:${inc.token_id}`));
  const r2 = groupR2ByAddress(newReviewAnomalies);
  const r2GroupsToAlert = r2.groups.filter((g) => !recentAlertKeys.has(`R2:${g.address}:null`));
  const reviewsToAlert = r2.single.filter((an) => !recentAlertKeys.has(`${an.rule}:${an.token_id}`));
  const infosToAlert = newInfoAnomalies.filter((an) => !recentAlertKeys.has(`${an.rule}:${an.token_id}`));

  const alertInsert = (severity: 'incident' | 'review' | 'info', message: string, alertType: string, tokenId: number | null) =>
    db
      .prepare('INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type, token_id) VALUES (?, ?, ?, 0, ?, ?)')
      .bind(nowIso, severity, fitAlert(message), alertType, tokenId);

  // Rule (c): group by `type`; any type with more than `MASS_INCIDENT_ALERT_THRESHOLD` alertable
  // incidents collapses to one chain-wide summary alert. Below the threshold, per-token alerts fire.
  const incidentsByType = new Map<string, typeof incidentsToAlert>();
  for (const inc of incidentsToAlert) {
    const list = incidentsByType.get(inc.type) ?? [];
    list.push(inc);
    incidentsByType.set(inc.type, list);
  }

  const incidentAlertStatements: D1PreparedStatement[] = [];
  for (const [type, incs] of incidentsByType) {
    if (incs.length > MASS_INCIDENT_ALERT_THRESHOLD) {
      // The summary key is `${type}:null`, so rule (b)'s dedupe window applies to it too; the
      // individual incidents are not suppressed, only this summary alert.
      if (!recentAlertKeys.has(`${type}:null`)) {
        incidentAlertStatements.push(alertInsert('incident', massIncidentMessage(type, incs), type, null));
      }
    } else {
      for (const inc of incs) {
        const scope = inc.token_id === null ? 'chain-wide' : `token ${inc.token_id}${inc.ticker ? ` (${inc.ticker})` : ''}`;
        // A collector_error is pegproof's own read failing, not an integrity incident (METHODOLOGY.md).
        const what = OPERATIONAL.includes(inc.type) ? `collector read failed (${inc.type})` : `unexplained integrity incident (${inc.type})`;
        incidentAlertStatements.push(alertInsert('incident', `${what} on ${scope}${stillOpen(inc.type)}: ${inc.details}`, inc.type, inc.token_id));
      }
    }
  }

  const alertStatements: D1PreparedStatement[] = [
    ...incidentAlertStatements,
    ...r2GroupsToAlert.map((g) => alertInsert('review', r2GroupMessage(g), `R2:${g.address}`, null)),
    ...reviewsToAlert.map((an) =>
      alertInsert(
        'review',
        `unexplained anomaly (rule ${an.rule}) needs review on token ${an.token_id}: ${an.explanation}`,
        an.rule,
        an.token_id
      )
    ),
    ...infosToAlert.map((an) => alertInsert('info', `anomaly (rule ${an.rule}) on token ${an.token_id}: ${an.explanation}`, an.rule, an.token_id)),
  ];
  if (alertStatements.length > 0) await db.batch(alertStatements);

  return {
    incidentsOpened: newIncidents.length,
    incidentAlertsQueued: incidentAlertStatements.length,
    reviewAlertsQueued: r2GroupsToAlert.length + reviewsToAlert.length,
    infoAlertsQueued: infosToAlert.length,
  };
}

/** The one statement shape for every "this token's dirty range needs another tick" path (lost the
 * priority contest, threw mid-attempt, or never reached by the budget guard). The range is always the
 * fully merged interval, so this is never an incremental widen. */
function upsertDeferred(db: D1Database, tokenId: number, range: { from: number; to: number }): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO dirty_deferred (token_id, from_block, to_block) VALUES (?, ?, ?)
         ON CONFLICT(token_id) DO UPDATE SET from_block = excluded.from_block, to_block = excluded.to_block`
    )
    .bind(tokenId, range.from, range.to);
}

/** Everything `runDetectorLoop` needs from runTick's step 6 selection. */
export interface DetectorLoopInput {
  nowIso: string;
  /** The ledger cursor R0 runs against. */
  cursorBlock: number;
  tokenById: ReadonlyMap<number, TokenMeta>;
  /** Fixed iteration order: dirty tokens first, then R0-pending-only tokens. */
  loopTokenIds: readonly number[];
  /** The dirty tokens selected this tick (their events are read and passed to the rules). */
  tokensToProcessSet: ReadonlySet<number>;
  /** Every token whose `r0_pending_block` the cursor covered at selection, dirty or not. Only these
   * get the clearing UPDATE. */
  pendingTokenIdSet: ReadonlySet<number>;
  workingRangeByToken: ReadonlyMap<number, { from: number; to: number }>;
  /** The budget guard, asked before each token. */
  overBudget: () => boolean;
}

export interface DetectorLoopResult {
  activeTokenIds: Set<number>;
  r0Deferred: number;
  budgetStopped: boolean;
  failedTokenIds: number[];
  pendingCleared: Set<number>;
}

/**
 * Step 6's detector loop: R0 then R1-R5 for each token in `loopTokenIds`, per-token isolated, with
 * the budget guard checked before each token (see the crash-tolerance note in runTick).
 *
 * Batch-first reads. When the loop reaches a token not yet preloaded, it reads, for that token and
 * the next `LATEST_ROWS_BATCH - 1`: their latest two snapshot rows in one statement
 * (`loadLatestSnapshotRows`), then every R0 window event read those rows call for in one
 * `db.batch()`. The rows are handed to R0 (its pair), to the rules' latest snapshot (rows[0]) and to
 * R4 (its pair), which each read the same rows again before. Detection is unchanged: the same rows,
 * the same era rule (`sameEraPair`), the same window, the same evaluation code. Loading at the
 * chunk's first token rather than before the loop keeps the guard meaningful: the reads are counted
 * before the guard is next asked, and a loop the guard stops early never reads for tokens past
 * the next chunk.
 *
 * A failed bulk read is not a failed token: if the snapshot read throws, the chunk's tokens read
 * their own rows as before; if a window statement or the event batch throws, the affected tokens
 * read their own events, inside their own try/catch.
 *
 * The `r0_pending_block` clear is issued only for tokens in `pendingTokenIdSet` whose R0 did not
 * defer; for any other token it was a no-op UPDATE.
 */
export async function runDetectorLoop(db: D1Database, input: DetectorLoopInput): Promise<DetectorLoopResult> {
  const { nowIso, cursorBlock, tokenById, loopTokenIds, tokensToProcessSet, pendingTokenIdSet, workingRangeByToken } = input;

  const activeTokenIds = new Set<number>();
  const eventsByToken = new Map<number, RuleEventInput[]>();
  let r0Deferred = 0;
  let budgetStopped = false;
  const failedTokenIds: number[] = [];
  const clearDeferredStatements: D1PreparedStatement[] = [];
  const postLoopDeferredStatements: D1PreparedStatement[] = [];
  const clearPendingStatements: D1PreparedStatement[] = [];
  const pendingCleared = new Set<number>();

  const preloaded = new Map<number, R0Preloaded>();
  let preloadedUpTo = 0;
  const preloadFrom = async (from: number): Promise<void> => {
    const ids = loopTokenIds.slice(from, from + LATEST_ROWS_BATCH).filter((id) => tokenById.has(id));
    preloadedUpTo = from + LATEST_ROWS_BATCH;
    if (ids.length === 0) return;
    let rowsByToken: Map<number, readonly SnapshotRow[]>;
    try {
      rowsByToken = await loadLatestSnapshotRows(db, ids);
    } catch (e) {
      console.warn('runDetectorLoop: batched snapshot read failed, tokens read their own:', e instanceof Error ? e.message : String(e));
      return;
    }
    const eventTokenIds: number[] = [];
    const eventStatements: D1PreparedStatement[] = [];
    for (const id of ids) {
      const rows = rowsByToken.get(id) ?? [];
      preloaded.set(id, { rows });
      try {
        const stmt = r0WindowEventsStatement(db, id, rows, cursorBlock);
        if (stmt) {
          eventStatements.push(stmt);
          eventTokenIds.push(id);
        }
      } catch {
        // This token reads its own window inside its own try/catch below.
      }
    }
    if (eventStatements.length === 0) return;
    try {
      const results = await db.batch<EventRow>(eventStatements);
      eventTokenIds.forEach((id, k) => {
        preloaded.set(id, { rows: rowsByToken.get(id) ?? [], events: results[k]?.results ?? [] });
      });
    } catch (e) {
      console.warn('runDetectorLoop: batched R0 event read failed, tokens read their own:', e instanceof Error ? e.message : String(e));
    }
  };

  for (let i = 0; i < loopTokenIds.length; i++) {
    const tokenId = loopTokenIds[i];

    // (c) Budget guard, checked before each token so none is partially processed; a token past
    // the budget is deferred whole, like one that lost the priority contest.
    if (input.overBudget()) {
      budgetStopped = true;
      for (let j = i; j < loopTokenIds.length; j++) {
        const remaining = loopTokenIds[j];
        if (tokensToProcessSet.has(remaining)) {
          postLoopDeferredStatements.push(upsertDeferred(db, remaining, workingRangeByToken.get(remaining)!));
        }
        // A remaining pending-only token needs no dirty_deferred entry: its r0_pending_block is
        // untouched, so the next tick's pending query picks it up again, oldest first.
      }
      break;
    }

    const meta = tokenById.get(tokenId);
    if (!meta) continue; // defensive: loopTokenIds only ever comes from rows this tick itself wrote/read
    activeTokenIds.add(tokenId);

    if (i >= preloadedUpTo) await preloadFrom(i); // never throws
    const pre = preloaded.get(tokenId) ?? {};

    // (b) Per-token isolation: a throw here (event read, R0, or runRules) is caught and logged
    // and does not stop the loop.
    try {
      if (tokensToProcessSet.has(tokenId)) {
        const range = workingRangeByToken.get(tokenId)!;
        const rows =
          (
            await db
              .prepare(
                'SELECT token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind FROM events WHERE token_id = ? AND block >= ? AND block <= ?'
              )
              .bind(tokenId, range.from, range.to)
              .all<RuleEventInput>()
          ).results ?? [];
        eventsByToken.set(tokenId, rows);
      }

      const r0Result = await runR0(db, tokenId, meta.treasuries, nowIso, cursorBlock, pre);
      if (r0Result === 'ledger-behind') {
        r0Deferred += 1; // no-op: cursor lags the snapshot window, r0_pending_block stays set for a later tick
      } else {
        // R0 reconciled this token's latest snapshot pair. Clear only a pending block the cursor
        // covers: a newer snapshot written after the candidate query still owes its own pass.
        if (pendingTokenIdSet.has(tokenId)) {
          clearPendingStatements.push(
            db.prepare('UPDATE tokens SET r0_pending_block = NULL WHERE id = ? AND r0_pending_block <= ?').bind(tokenId, cursorBlock)
          );
        }
        pendingCleared.add(tokenId);
      }

      // The rules' latest snapshot is the most recent of the rows already read (same order, same
      // row as `ORDER BY block DESC, id DESC LIMIT 1`).
      let latestSnap: RuleSnapshotInput | null;
      if (pre.rows) {
        const top = pre.rows[0];
        latestSnap = top ? { block: top.block, treasury_balance: top.treasury_balance, total_supply: top.total_supply } : null;
      } else {
        latestSnap =
          (await db
            .prepare('SELECT block, treasury_balance, total_supply FROM balance_snapshots WHERE token_id = ? ORDER BY block DESC, id DESC LIMIT 1')
            .bind(tokenId)
            .first<RuleSnapshotInput>()) ?? null;
      }

      const tokenMeta: RuleTokenMeta = { decimals: meta.decimals, emission: meta.emission, treasuries: meta.treasuries, redemptions: meta.redemptions };
      await runRules(db, tokenId, eventsByToken.get(tokenId) ?? [], latestSnap, tokenMeta, nowIso, pre.rows);
      // Reprocessing tolerance of a repeat pass over the same range: R1-R5 dedupe against
      // `anomalies` (R1-R3 on (token_id, rule, trigger_tx_hash, trigger_log_index); R4 on
      // (token_id, window_from_block, window_to_block); R5 on (token_id, rule, explanation)), and
      // R0's `integrity_incidents` writes dedupe through `alreadyOpen()` (detect-r0.ts). Nothing here
      // auto-confirms or auto-resolves, so a duplicate row is just one extra row for review.

      if (tokensToProcessSet.has(tokenId)) {
        // The capture phase wrote this token's row; it is cleared only now that the token succeeded.
        clearDeferredStatements.push(db.prepare('DELETE FROM dirty_deferred WHERE token_id = ?').bind(tokenId));
      }
    } catch (e) {
      failedTokenIds.push(tokenId);
      console.error(
        `runTick: detector loop failed for token ${tokenId} (isolated — other tokens still ran):`,
        e instanceof Error ? e.message : String(e)
      );
      if (tokensToProcessSet.has(tokenId)) {
        // Retry next tick whether or not it already had a deferred entry; a brand-new token
        // that fails must not lose its working interval.
        postLoopDeferredStatements.push(upsertDeferred(db, tokenId, workingRangeByToken.get(tokenId)!));
      }
    }
  }

  const followUpDeferredStatements = [...clearDeferredStatements, ...clearPendingStatements, ...postLoopDeferredStatements];
  if (followUpDeferredStatements.length > 0) await db.batch(followUpDeferredStatements);

  return { activeTokenIds, r0Deferred, budgetStopped, failedTokenIds, pendingCleared };
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cron-only extras for `runTick`; `/__tick` and tests pass neither unless they mean to. */
export interface TickOptions {
  /** Ask GitHub to run the ingest relay (step 0). */
  dispatchRelay?: boolean;
  /** Run the once-a-day Robinhood official token list check (step 8b) with this fetch. */
  robinhoodListFetch?: typeof fetch;
}

/**
 * Runs one full tick against an already-constructed `Clients` pair. Never throws: every failure path
 * records a `ticks` row (best-effort, see `tryRun`) and returns normally. See the module doc
 * comment's exception-safety paragraph.
 *
 * `sleepFn` is forwarded to every `takeSnapshots` call, which uses it to pace pinned-read waves
 * (`PINNED_READ_STAGGER_BATCHES` in snapshots.ts). Production never passes it; tests where many
 * tokens become due in one call inject a no-op to avoid multi-second real waits.
 */
export async function runTick(
  rawDb: D1Database,
  clients: Clients,
  env: Env,
  nowIso: string,
  sleepFn: SleepFn = realSleep,
  options: TickOptions = {}
): Promise<TickResult> {
  // `db` shadows `rawDb`: the D1-statement-counting wrapper for the rest of this function. Only
  // `.prepare()` is counted; wrapping `.batch()` too would double-count (see `withD1Counting`).
  const { db, getCount: getD1Statements } = withD1Counting(rawDb);
  return withFetchCounting(async (getSubrequests) => {
    const start = Date.now();
    // Declared outside the steps-2-11 try block so the exception-safety catch can include the
    // diagnostics gathered before a mid-tick throw. Nothing below may re-declare `noteParts`: a
    // shadowing `const` inside the try block would leave the catch seeing an empty array.
    const noteParts: string[] = [];

    // Per-tick cost counters, appended to every exit path's note (`resolveAnchors` failure, success,
    // the steps-2-11 catch). `withFetchCounting` does not see D1, so this is the only measure of the
    // ~1,000 D1 binding-call ceiling and wall time. `durationMs` is passed in so the text matches the
    // `duration_ms` column in the same `ticks` row.
    //
    // `phases ms:` splits the wall time by tick phase (each figure is the time since the previous phase
    // ended), so a slow tick shows where its time went. Only phases reached are listed: a tick that
    // fails mid-way lists the ones it completed.
    const phases: string[] = [];
    let phaseStart = start;
    const endPhase = (name: string) => {
      const now = Date.now();
      phases.push(`${name}=${now - phaseStart}`);
      phaseStart = now;
    };
    const budgetNote = (durationMs: number) =>
      `d1_statements=${getD1Statements()} wall_ms=${durationMs}` + (phases.length > 0 ? `; phases ms: ${phases.join(', ')}` : '');

    // 0. Ask GitHub to run the ingest relay (cron-driven ticks only, via `options.dispatchRelay`).
    // It runs before the anchor read because the relay is useful even when this tick's anchor read
    // fails, and it keeps the dispatch inside this tick's fetch counting. `/__tick` never dispatches,
    // or the relay's own tick call would trigger another relay run.
    let relayDispatched = false;
    // Fails closed: an unset RELAY_WORKFLOW skips the dispatch as an unset token does, and a
    // malformed one skips it with a note (never echoing the value).
    const relayTarget = options.dispatchRelay && env.GH_DISPATCH_TOKEN ? parseRelayWorkflow(env.RELAY_WORKFLOW) : null;
    if (options.dispatchRelay && env.GH_DISPATCH_TOKEN && env.RELAY_WORKFLOW !== undefined && relayTarget === null) {
      noteParts.push('relay dispatch skipped: RELAY_WORKFLOW is not owner/repo/workflow.yml; ingesting directly');
      console.warn('relay dispatch skipped: RELAY_WORKFLOW is not owner/repo/workflow.yml');
    }
    if (relayTarget !== null && env.GH_DISPATCH_TOKEN) {
      const outcome = await dispatchRelay(env.GH_DISPATCH_TOKEN, relayTarget);
      if (outcome.kind === 'dispatched') {
        relayDispatched = true;
        noteParts.push('relay dispatched');
      } else if (outcome.kind === 'auth-rejected' || outcome.kind === 'workflow-missing') {
        // Both mean the relay has silently stopped being triggered, so both alert. The text names
        // the cause because the fix differs (renew the token, or check the workflow's repo). Separate alert
        // types keep one alert from suppressing the other inside the 24h window.
        const auth = outcome.kind === 'auth-rejected';
        noteParts.push(`relay dispatch ${auth ? 'token rejected' : 'workflow not found or disabled'} (HTTP ${outcome.status}); ingesting directly`);
        const cause = auth
          ? `token rejected (HTTP ${outcome.status}): GH_DISPATCH_TOKEN is expired, revoked or lacks permission`
          : `workflow not found or disabled (HTTP ${outcome.status}): ${relayTarget.workflow} was renamed, disabled or is no longer visible to the token`;
        await tryRun(() =>
          queueAlert(
            db,
            'incident',
            `ingest relay dispatch failed, ${cause}. ` +
              'The collector falls back to its own rate-limited log fetch, so the ledger will lag the chain until this is fixed.',
            nowIso,
            { alertType: auth ? 'relay_dispatch_auth' : 'relay_dispatch_workflow', tokenId: null, windowMs: RELAY_AUTH_ALERT_WINDOW_MS }
          )
        );
      } else {
        noteParts.push(`relay dispatch failed (${outcome.reason}); ingesting directly`);
      }
    }
    endPhase('dispatch');

    // 1. Resolve anchors first. Failure means no block to pin to this tick: record a failed tick
    // and return (no throw out of the scheduled handler).
    let anchors;
    try {
      anchors = await resolveAnchors(clients);
      endPhase('anchors');
    } catch (e) {
      endPhase('anchors');
      noteParts.push(`resolveAnchors failed: ${e instanceof Error ? e.message : String(e)}`);
      // assessStall is not called here: without an anchor, feeding it a stale one could declare a
      // spurious gap for what may be a transient RPC outage. Everything below is best-effort
      // (`tryRun`, via `recordTickFailure`) since this is itself a degraded path.
      let rowsWritten = 1; // +1 for this tick's own row, written next — best-effort floor
      // Without an anchor the ledger cannot be compared to the chain, so published coverage must stop
      // claiming 'complete' (materializeTick treats a null head as lagging).
      await tryRun(async () => {
        const cursor = await db.prepare('SELECT last_block FROM cursors WHERE id = 1').first<{ last_block: number }>();
        if (!cursor) return;
        await materializeTick(db, nowIso, cursor.last_block, null);
        noteParts.push('coverage downgraded: chain head unknown');
      });
      await tryRun(async () => {
        const alertsThisTick = await countRows(db, 'SELECT COUNT(*) as n FROM alerts_outbox WHERE ts = ?', [nowIso]);
        rowsWritten = alertsThisTick + 1;
      });
      const durationMs = Date.now() - start;
      const subrequests = getSubrequests();
      noteParts.push(budgetNote(durationMs));
      const note = noteParts.join('; ');
      await recordTickFailure(db, env, nowIso, note, { anchorBlock: null, durationMs, subrequests, rowsWritten });
      return { ok: false, anchorBlock: null, note, durationMs, subrequests, rowsWritten };
    }

    // Steps 2-11 run end to end inside this try (see the module doc comment's exception-safety
    // paragraph); any throw lands in the catch instead of escaping runTick.
    try {
      // 2. Seed the registry (gated: writes once per isolate, see ensureTokenIdByAddr) and build
      // this tick's token metadata. Passing this tick's `nowIso` lets a registry-change rebaseline
      // incident opened here be alerted by this tick's `composeTickAlerts` (step 8).
      const tokenIdByAddr = await ensureTokenIdByAddr(db, nowIso);
      // Queue tokens new to the registry for the history backfill and settle queued rows
      // (history-backfill.ts). Bookkeeping only: a failure is noted and retried next tick.
      try {
        const backfillNote = await reconcileBackfillQueue(db, nowIso);
        if (backfillNote) noteParts.push(backfillNote);
      } catch (e) {
        console.error('reconcileBackfillQueue failed', e);
        noteParts.push(`backfill queue FAILED: ${e instanceof Error ? e.message : String(e)}`);
      }
      endPhase('seed');
      const tokens = composeTokenMeta(tokenIdByAddr);
      const tokenById = new Map(tokens.map((t) => [t.id, t]));
      const allTokenIds = tokens.map((t) => t.id);

      const snapshotTokens: SnapshotToken[] = tokens.map((t) => {
        const f = feedForToken(t.address);
        return { id: t.id, address: t.address, treasuries: t.treasuries, priceFeed: f ? { feed: f.feed, decimals: f.decimals } : undefined };
      });
      const tokenByAddr: TokenByAddr = new Map(tokens.map((t) => [t.address, { id: t.id, treasuries: t.treasuries, redemptions: t.redemptions }]));

      // 3. Snapshots, immediately after anchors to minimize pinning slack. Batched at
      // D1_IN_CLAUSE_BATCH: takeSnapshots builds two IN-clause queries over the tokens it is given,
      // and its logic is per token, so batches summed equal one large call.
      //
      // BOOTSTRAP_BATCH_TOKENS is a global per-tick budget, not per chunk: the 192 tokens split into
      // 100+92, and a fixed per-chunk cap would allow up to 2x the bootstrap work. `bootstrapRemaining`
      // drops by `written + errors` per call and is the next chunk's cap. The hourly path is not
      // affected (see `bootstrapCap` in snapshots.ts).
      let snapshotResult = { written: 0, errors: 0 };
      let bootstrapRemaining = BOOTSTRAP_BATCH_TOKENS;
      for (const batch of chunkArray(snapshotTokens, D1_IN_CLAUSE_BATCH)) {
        // STALE_REFRESH_CAP_TOKENS is a per-call cap (not global like bootstrapRemaining), so up to
        // 2x per tick across two chunks; see `takeSnapshots`' `staleRefreshCap`.
        const r = await takeSnapshots(db, clients, batch, anchors, nowIso, bootstrapRemaining, sleepFn, STALE_REFRESH_CAP_TOKENS);
        snapshotResult = { written: snapshotResult.written + r.written, errors: snapshotResult.errors + r.errors };
        // `written + errors` includes stale-refresh tokens as well as bootstrap ones, so a chunk can
        // process more than `bootstrapRemaining` and the subtraction can go negative. Clamp at 0 here
        // rather than relying on `capWithRotation` (snapshots.ts) to clamp it later.
        bootstrapRemaining = Math.max(0, bootstrapRemaining - (r.written + r.errors));
      }
      endPhase('snapshots');

      // 4. Uniform lag guard for every tick source (cron, relay --tick, manual POST); see
      // TICK_INGEST_LAG_CEILING_BLOCKS. The cursor is read before ingest runs, since ingest moves it.
      const preIngestCursor = await db.prepare('SELECT last_block FROM cursors WHERE id = 1').first<{ last_block: number }>();
      const ingestLag = preIngestCursor ? Number(anchors.anchor.number) - preIngestCursor.last_block : 0;
      const skipIngest = preIngestCursor !== null && ingestLag > TICK_INGEST_LAG_CEILING_BLOCKS;

      // 5. Ingest, using the dedicated non-batch logs client (clients.logs), never clients.pinned: RH
      // RPC rate-limits eth_getLogs from shared edge IPs, and under a batched transport a 429 crashes
      // viem's batch-response mapper with an error ingest cannot classify (see ingest.ts and
      // LOGS_CLIENT_CONFIG in chain.ts).
      //
      // Skipped when the 4b guard tripped; later stages still run on the existing
      // `ingest_dirty`/snapshot state.
      //
      // Also skipped when this tick dispatched the relay and the cursor is within
      // `RELAY_DELEGATED_MAX_LAG_BLOCKS`: the relay fetches from IPs the public RPC does not throttle,
      // while this worker's own `eth_getLogs` usually 429s and, when it lands, races the relay's chunk
      // writes on the cursor compare-and-set. Only ingest is skipped; snapshots, detectors,
      // materialization, the dead-man check and the alert flush keep their 10-minute cadence.
      const delegateIngest = !skipIngest && relayDispatched && preIngestCursor !== null && ingestLag <= RELAY_DELEGATED_MAX_LAG_BLOCKS;
      const ingestResult = skipIngest
        ? ({ stalled: 'lag-ceiling' } as const)
        : delegateIngest
          ? ({ stalled: 'delegated' } as const)
          : await ingest(db, clients.logs, tokenByAddr, anchors.anchor);

      // R0 needs to know how far the ingest cursor actually got, not just whether this tick's ingest
      // succeeded. `ingest` and gaps.ts's rebaseline keep the `cursors` row current in every outcome,
      // so one read here covers every branch. With sustained eth_getLogs 429s the cursor can sit behind
      // a pinned snapshot's block, and R0 defers instead of reconciling an incomplete ledger window
      // (see `cursorBlock` in detect-r0.ts).
      const cursorRow = await db.prepare('SELECT last_block FROM cursors WHERE id = 1').first<{ last_block: number }>();
      const cursorBlock = cursorRow?.last_block ?? 0; // defensive: unreachable once ingest has run at least once
      endPhase('ingest');

      // The record of use: Robinhood's role registry, read through HyperSync. Its failure is noted and
      // never decides the tick, which stays the ledger's.
      try {
        const control = await readControlEvents(db, env, (input, init) => fetch(input, init), Number(anchors.anchor.number), nowIso);
        if (control.inserted > 0) noteParts.push(`control events +${control.inserted}`);
        if (control.multipliers > 0) noteParts.push(`multiplier events +${control.multipliers}`);
      } catch (e) {
        noteParts.push(`control: ${e instanceof Error ? e.message : String(e)}`);
      }
      endPhase('control');

      // Reuses the outer `noteParts`; a `const noteParts` here would shadow it and the catch would
      // lose everything pushed below.
      let ok = true;

      if ('stalled' in ingestResult) {
        if (ingestResult.stalled === 'initialized') {
          // First-ever tick: ingest.ts already wrote a ticks row (ok=1, "cursor initialized at
          // anchor"); expected bootstrap behavior.
          noteParts.push('cursor initialized this tick (first run)');
        } else if (ingestResult.stalled === 'delegated') {
          // Not a stall: ingestion was handed to the relay on purpose and the cursor is within
          // bounds, so ok stays true.
          noteParts.push(`ingest delegated to relay (cursor lag ${ingestLag})`);
        } else if (ingestResult.stalled === 'lag-ceiling') {
          // Deliberately ok=false although the skip is healthy: assessStall only compares
          // cursor-vs-anchor distance when the latest `ticks` row is `ok=0`. See
          // TICK_INGEST_LAG_CEILING_BLOCKS.
          ok = false;
          noteParts.push(`ingest skipped: cursor lag ${ingestLag} > ceiling`);
        } else {
          ok = false;
          noteParts.push(`ingest stalled: ${ingestResult.stalled}`);
        }
      } else {
        noteParts.push(`ingest ${ingestResult.from}-${ingestResult.to} inserted=${ingestResult.inserted} chunks=${ingestResult.chunks}`);
      }
      noteParts.push(`snapshots written=${snapshotResult.written} errors=${snapshotResult.errors}`);

      // 6. Detectors: R0 then R1-R5, scoped to tokens with new data this tick: events queued in
      // `ingest_dirty` (schema.sql), or a fresh snapshot taken this tick (matched by nowIso). They
      // run before stall bookkeeping per the module header; a gap declared this tick only opens an
      // incident, and the forced baseline row lands on the next tick's takeSnapshots.
      //
      // `ingest_dirty` is read unconditionally, even when this tick's own ingest stalled or did
      // nothing, because the relay's POST path leaves rows there too. Step 5's `ingest()` writes
      // its markers through the same `writeChunk`, so no union with `ingestResult.from`/`.to` is needed.
      //
      // Watermark: it always advances to the max `ingest_dirty.id` read this tick, over a bounded read
      // (`LIMIT DIRTY_ROWS_PER_TICK`), regardless of whether the detector loop processes every token
      // read. At most `DIRTY_TOKENS_PER_TICK` distinct tokens are selected, deferred ones first; the
      // others get their merged interval upserted into `dirty_deferred`, so the cleanup DELETE below
      // loses nothing. A processed token's `dirty_deferred` row is deleted in the same step, so later
      // intervals only come from rows past the watermark and no block range is examined twice (R0-R3
      // do not dedupe, so re-examination would re-draft anomalies).
      //
      // It is a watermark rather than a per-token DELETE because the materializer (step 6b) is a
      // second consumer of the same queue, and two consumers deleting rows would starve each other.
      // Rows are removed only once every registered consumer's watermark has passed them.
      //
      // Crash tolerance, three parts:
      //   (a) Capture first: the `dirty_deferred` upsert of every selected and every contest-losing
      //       token's range, plus the watermark advance, commit in one batch before the detector loop
      //       starts, and the bounded cleanup follows. None depends on the loop, so a later failure
      //       or a kill cannot lose a range; a token's row is deleted only after it succeeds.
      //   (b) Per-token isolation: each token's R0/runRules attempt has its own try/catch. A throw is
      //       logged (console.error) and the loop continues; the failed token's working range is
      //       upserted into `dirty_deferred` for retry, like one that lost the contest.
      //   (c) Budget guard before each token (`DETECTOR_LOOP_MAX_D1_STATEMENTS` /
      //       `DETECTOR_LOOP_MAX_WALL_MS`): when exceeded the loop stops cleanly and every
      //       not-yet-reached token is deferred. R3 and R5 have per-tick event caps
      //       (`R3_MAX_EVENTS_PER_TICK`, `R5_MAX_EVENTS_PER_TICK`), and R1 is O(1) per event, so a
      //       long-deferred interval stays CPU-safe.
      //
      // R4/R5 dedupe against `anomalies`; R0/R1/R2/R3 do not, so a repeat pass over the same range
      // could draft a duplicate row (visible to a human reviewer, never silently confirmed).

      // Steps 6b-6d run inside the lock below: materializeTick commits absolute bucket and summary
      // values, so an older pass committing after a newer one would regress them.
      const publishSteps = async (): Promise<void> => {
        // 6b. Materialize: the second consumer of the ingest_dirty queue (buckets, public summary, site
        // snapshot; batch-first, see materialize.ts). A materializer error must never take down
        // collection: its watermark does not advance and the next tick retries; it is noted, not thrown.
        //
        // Budget check: see PRE_MATERIALIZE_MAX_D1_STATEMENTS. Skipping is a noted no-op. A tick past
        // that ceiling before step 6b is pathological, and materializeTick alone costs up to ~658
        // statements.
        //
        // The detector loop is cut first and step 6b last on purpose. A deferred token goes to
        // `dirty_deferred` with priority and is picked up a tick later; nothing is lost and no public
        // claim changes. Step 6b writes the public surface (`public_token_summary`,
        // `public_site_snapshot`); skipping it instead would keep detecting while the published numbers
        // silently stopped advancing. So publish current facts and defer detection by one tick, not the
        // other way around.
        if (shouldSkipMaterialize(getD1Statements())) {
          noteParts.push(`materialize skipped: d1_statements=${getD1Statements()} over ceiling`);
        } else {
          // A loaded backfill's buckets first (history-backfill.ts), under the same lock as the
          // materializer, so the two never write one bucket from different reads.
          try {
            const rebuilt = await rebuildBackfilledBuckets(db, nowIso);
            if (rebuilt) noteParts.push(rebuilt);
          } catch (e) {
            console.error('rebuildBackfilledBuckets failed', e);
            noteParts.push(`backfill buckets FAILED: ${e instanceof Error ? e.message : String(e)}`);
          }
          try {
            const mat = await materializeTick(db, nowIso, cursorBlock, Number(anchors.anchor.number));
            noteParts.push(`materialize buckets=${mat.bucketsTouched} summaries=${mat.summariesRefreshed}`);
          } catch (e) {
            console.error('materializeTick failed', e);
            noteParts.push(`materialize FAILED: ${e instanceof Error ? e.message : String(e)}`);
          }
          try {
            const outcome = await maybeFreezeWeeklyReport(db, nowIso);
            if (outcome && 'frozen' in outcome) noteParts.push(`weekly report frozen: ${outcome.frozen}`);
            else if (outcome) noteParts.push(`weekly report ${outcome.skipped} not published: ${outcome.reason}`);
          } catch (e) {
            console.error('maybeFreezeWeeklyReport failed', e);
            noteParts.push(`weekly report freeze FAILED: ${e instanceof Error ? e.message : String(e)}`);
          }
          // The full-history proof (history-proof.ts) is gated inside the call to about once an hour;
          // a failure is noted and retried next tick.
          try {
            const history = await runHistoryPass(db, nowIso);
            if (history.ran) noteParts.push(historyNote(history));
          } catch (e) {
            console.error('runHistoryPass failed', e);
            noteParts.push(`history proof FAILED: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      };

      // Tick overlap lock (detector-lock.ts): while another tick is inside this section, or in the
      // publishing steps that follow it, this one skips both. Nothing is lost: the watermark is not
      // read or advanced, so the same ingest_dirty rows, dirty_deferred entries and r0_pending blocks
      // are all still there for the next tick.
      // Fails open: no table yet, or any acquire error, runs the section unlocked as before.
      const detectorLockHolder = `${nowIso}/${crypto.randomUUID()}`;
      const detectorLock = await acquireDetectorLock(db, detectorLockHolder, Date.now());
      if (detectorLock.kind === 'held') {
        noteParts.push('detectors and materialize skipped: another tick holds the detector lock');
        endPhase('detectors');
        endPhase('materialize');
      } else {
        if (detectorLock.kind === 'unavailable') {
          console.warn('detector lock unavailable, running detectors unlocked:', detectorLock.reason);
          noteParts.push('detector lock unavailable, detectors ran unlocked');
        }
        try {
          const detectorsWatermarkRow = await db
            .prepare('SELECT last_id FROM dirty_watermarks WHERE consumer = ?')
            .bind(DIRTY_WATERMARK_CONSUMER)
            .first<{ last_id: number }>();
          const detectorsWatermark = detectorsWatermarkRow?.last_id ?? 0;

          // Bounded read (LIMIT, never the whole backlog). ORDER BY id ASC matters only so that
          // `maxIdReadThisTick` is the max of what the LIMIT returns.
          const dirtyRowsRead =
            (
              await db
                .prepare('SELECT id, token_id, from_block, to_block FROM ingest_dirty WHERE id > ? ORDER BY id ASC LIMIT ?')
                .bind(detectorsWatermark, DIRTY_ROWS_PER_TICK)
                .all<{ id: number; token_id: number; from_block: number; to_block: number }>()
            ).results ?? [];
          const maxIdReadThisTick = dirtyRowsRead.length > 0 ? dirtyRowsRead[dirtyRowsRead.length - 1].id : detectorsWatermark;

          // This tick's fresh contribution per token: collapsed [MIN(from_block), MAX(to_block)] over its
          // rows in this read (one indexed events query per token later, not per row). `minId` only orders
          // brand-new tokens in the priority selection below.
          const freshRangeByToken = new Map<number, { from: number; to: number; minId: number }>();
          for (const row of dirtyRowsRead) {
            const existing = freshRangeByToken.get(row.token_id);
            if (!existing) {
              freshRangeByToken.set(row.token_id, { from: row.from_block, to: row.to_block, minId: row.id });
            } else {
              existing.from = Math.min(existing.from, row.from_block);
              existing.to = Math.max(existing.to, row.to_block);
              existing.minId = Math.min(existing.minId, row.id);
            }
          }

          // Every token still waiting from an earlier tick (see `dirty_deferred` in schema.sql): at most
          // one row per token, so it is read in full every tick, never LIMIT-ed.
          const deferredRows =
            (
              await db.prepare('SELECT token_id, from_block, to_block FROM dirty_deferred').all<{ token_id: number; from_block: number; to_block: number }>()
            ).results ?? [];
          const deferredByToken = new Map<number, { from: number; to: number }>();
          for (const row of deferredRows) deferredByToken.set(row.token_id, { from: row.from_block, to: row.to_block });

          // This tick's working interval per token: the prior deferred interval and the fresh rows,
          // merged.
          const workingRangeByToken = new Map<number, { from: number; to: number }>();
          for (const [tokenId, r] of deferredByToken) workingRangeByToken.set(tokenId, { from: r.from, to: r.to });
          for (const [tokenId, r] of freshRangeByToken) {
            const existing = workingRangeByToken.get(tokenId);
            if (!existing) {
              workingRangeByToken.set(tokenId, { from: r.from, to: r.to });
            } else {
              existing.from = Math.min(existing.from, r.from);
              existing.to = Math.max(existing.to, r.to);
            }
          }

          // Selection for the detector loop's own budget, independent of the watermark above.
          // Previously deferred tokens go first. They sort by `from_block`, not `token_id`: sorting by id
          // lets the same lowest-id tokens win every tick under sustained saturation and starves
          // higher-id ones (GLD/SHY, onboarded later, are that shape). `from_block` only moves backward
          // the longer a token stays deferred (the merge above takes the min), so it is the existing proxy
          // for how long it has waited; `token_id` breaks exact ties.
          const previouslyDeferredTokenIds = Array.from(deferredByToken.keys()).sort(
            (a, b) => deferredByToken.get(a)!.from - deferredByToken.get(b)!.from || a - b
          );
          const brandNewTokenIds = Array.from(freshRangeByToken.keys())
            .filter((id) => !deferredByToken.has(id))
            .sort((a, b) => freshRangeByToken.get(a)!.minId - freshRangeByToken.get(b)!.minId);
          const priorityOrder = [...previouslyDeferredTokenIds, ...brandNewTokenIds];
          const tokensToProcess = priorityOrder.slice(0, DIRTY_TOKENS_PER_TICK);
          const tokensStillDeferred = priorityOrder.slice(DIRTY_TOKENS_PER_TICK);

          // The one statement shape for every "needs another tick" path below (lost the priority contest,
          // threw mid-attempt, or never reached by the budget guard). `workingRangeByToken` is already the
          // fully merged interval, so this is never an incremental widen.
          const upsertDeferredStatement = (tokenId: number, range: { from: number; to: number }) => upsertDeferred(db, tokenId, range);

          // === Capture phase: one batch before the detector loop runs, see the crash-tolerance note
          // above. Every selected token's working range is persisted together with the watermark
          // advance (the rows it came from stop being re-read), so a kill anywhere in the loop loses
          // nothing; the loop deletes each row only once its token succeeds. ===
          const captureStatements: D1PreparedStatement[] = [...tokensToProcess, ...tokensStillDeferred].map((tokenId) =>
            upsertDeferredStatement(tokenId, workingRangeByToken.get(tokenId)!)
          );

          // Watermark advance (unconditional, see above) and bounded cleanup. The advance is gated on
          // `dirtyRowsRead.length > 0` to avoid a D1 write on an empty tick (D1's write budget has been hit
          // before); `WHERE excluded.last_id > ...last_id` makes it a no-op if nothing newer was read.
          //
          // The cleanup DELETE runs every tick, not just when this tick read rows: a prior tick's cleanup
          // may have hit its limit and left a backlog. `MIN(last_id)` across all registered consumers
          // ('detectors' and the materializer) is the safety condition: a row can be deleted only once
          // every consumer has passed it.
          if (dirtyRowsRead.length > 0) {
            captureStatements.push(
              db
                .prepare(
                  `INSERT INTO dirty_watermarks (consumer, last_id) VALUES (?, ?)
                     ON CONFLICT(consumer) DO UPDATE SET last_id = excluded.last_id WHERE excluded.last_id > dirty_watermarks.last_id`
                )
                .bind(DIRTY_WATERMARK_CONSUMER, maxIdReadThisTick)
            );
          }
          if (captureStatements.length > 0) await db.batch(captureStatements);
          await db
            .prepare(
              `DELETE FROM ingest_dirty WHERE id IN (
                 SELECT id FROM ingest_dirty WHERE id <= (SELECT MIN(last_id) FROM dirty_watermarks) LIMIT ?
               )`
            )
            .bind(DIRTY_CLEANUP_BATCH_LIMIT)
            .run();

          // === Detector loop (per-token isolated, with an in-loop budget guard) ===
          // The iteration order is fixed before the loop starts: `tokensToProcess` first, then every token
          // with an R0 reconciliation still owed (`tokens.r0_pending_block`, set by takeSnapshots) whose
          // snapshot block the ledger cursor already covers, oldest first, not already in that set. A
          // pending block beyond the cursor is left alone (R0 would only defer it and the column keeps it
          // queued). A stable list lets the budget guard say exactly which tokens are deferred.
          const pendingRows =
            (
              await db
                .prepare('SELECT id FROM tokens WHERE r0_pending_block IS NOT NULL AND r0_pending_block <= ? ORDER BY r0_pending_block ASC, id ASC')
                .bind(cursorBlock)
                .all<{ id: number }>()
            ).results ?? [];
          const tokensToProcessSet = new Set(tokensToProcess);
          const pendingTokenIds = pendingRows.map((r) => r.id).filter((id) => !tokensToProcessSet.has(id));
          const loopTokenIds = [...tokensToProcess, ...pendingTokenIds];

          const pendingTokenIdSet = new Set(pendingRows.map((r) => r.id));
          const { activeTokenIds, r0Deferred, budgetStopped, failedTokenIds, pendingCleared } = await runDetectorLoop(db, {
            nowIso,
            cursorBlock,
            tokenById,
            loopTokenIds,
            tokensToProcessSet,
            pendingTokenIdSet,
            workingRangeByToken,
            overBudget: () => getD1Statements() >= DETECTOR_LOOP_MAX_D1_STATEMENTS || Date.now() - start >= DETECTOR_LOOP_MAX_WALL_MS,
          });

          // Dirty-queue tokens and R0-pending tokens are reported separately: `tokensToProcess.length`
          // never exceeds DIRTY_TOKENS_PER_TICK, while pending tokens (uncapped by it, bounded by the
          // loop's budget guard) never overlap with the dirty set. `activeTokenIds.size` is the true total
          // the loop reached, since the budget guard can stop it early.
          noteParts.push(
            `detectors ran for ${activeTokenIds.size} token(s) (dirty=${tokensToProcess.length}/cap ${DIRTY_TOKENS_PER_TICK}, pending=${pendingTokenIds.length})`
          );
          if (tokensStillDeferred.length > 0) {
            noteParts.push(`${tokensStillDeferred.length} token(s) still deferred (cap=${DIRTY_TOKENS_PER_TICK})`);
          }
          if (failedTokenIds.length > 0) {
            // Aggregate count only; per-token detail goes to console.error above.
            noteParts.push(`${failedTokenIds.length} token(s) failed detector processing (isolated, see logs)`);
          }
          if (budgetStopped) {
            noteParts.push(`detector loop budget exhausted mid-tick (d1_statements=${getD1Statements()}) — remaining dirty tokens deferred`);
          }
          if (r0Deferred > 0) noteParts.push(`r0 deferred for ${r0Deferred} token(s) (ledger-behind)`);
          const r0PendingBacklog = pendingTokenIds.filter((id) => !pendingCleared.has(id)).length;
          if (r0PendingBacklog > 0) noteParts.push(`r0 pending backlog ${r0PendingBacklog}`);
          endPhase('detectors');
          await publishSteps();
          endPhase('materialize');
        } finally {
          if (detectorLock.kind === 'acquired') await releaseDetectorLock(db, detectorLockHolder);
        }
      }


      // 7. Stall bookkeeping, after the detectors per the tick order. Runs only when ingest reported a
      // genuine stall (not the 'initialized' or 'delegated' markers).
      let gapDeclared = false;
      if ('stalled' in ingestResult && ingestResult.stalled !== 'initialized' && ingestResult.stalled !== 'delegated') {
        const stallResult = await assessStall(db, anchors.anchor, nowIso);
        if (stallResult === 'gap-declared') {
          const gapRow = await db
            .prepare('SELECT from_block, to_block FROM gaps ORDER BY id DESC LIMIT 1')
            .first<{ from_block: number; to_block: number }>();
          if (gapRow) {
            await rebaseline(db, allTokenIds, { from: gapRow.from_block, to: gapRow.to_block }, nowIso);
            gapDeclared = true;
            noteParts.push(`gap declared blocks ${gapRow.from_block}-${gapRow.to_block}, rebaseline opened for ${allTokenIds.length} token(s)`);
          }
        } else if (stallResult === 'stalled') {
          noteParts.push('within stall ceiling, will retry next tick');
        }
      }
      endPhase('stall');

      // 8. Alert composition. This module owns alert text (factual, "unexplained ...", never
      // accusations). Rows opened this tick stamp opened_at=nowIso, which is the scope of the query.
      // See `composeTickAlerts` for the coalescing rules.
      const alertCounts = await composeTickAlerts(db, nowIso);
      if (alertCounts.incidentsOpened > 0) noteParts.push(`${alertCounts.incidentsOpened} incident(s) opened`);

      // 8b. Once a UTC day, compare the registry with Robinhood's official token list (cron ticks
      // only, via `options.robinhoodListFetch`). Runs after ingest, snapshots, detectors and the
      // materializer, never throws (and is wrapped again here), so it cannot affect any of them;
      // its alerts go out with this tick's flush.
      if (options.robinhoodListFetch) {
        const fetchFn = options.robinhoodListFetch;
        await tryRun(async () => {
          const list = await checkRobinhoodList(db, nowIso, { fetchFn });
          if (list.outcome !== 'skipped') noteParts.push(`robinhood list check ${list.outcome} (${list.findings} finding(s), ${list.alertsQueued} alert(s))`);
        });
      }

      // 9. Dead-man switch.
      await deadman(db, nowIso);
      await dailyLiveness(db, nowIso);

      // 10. Flush the alert outbox (outbox-only accepted state until Telegram creds are provisioned).
      await flushAlerts(db, env, nowIso);
      endPhase('alerts');

      // 11. rows_written, best-effort: newly INSERTED rows this tick across the audit tables this
      // handler can attribute (events, balance_snapshots, integrity_incidents, anomalies, gaps,
      // alerts_outbox) plus this tick's own ticks row. UPDATEs (cursor advances, delivered/resolved
      // flips) are excluded. Incidents are counted directly, not via
      // composeTickAlerts' `incidentsOpened`, which is scoped to `resolved = 0`: an incident
      // auto-resolved moments later was still inserted.
      const incidentsThisTick = await countRows(db, 'SELECT COUNT(*) as n FROM integrity_incidents WHERE opened_at = ?', [nowIso]);
      const anomaliesThisTick = await countRows(db, 'SELECT COUNT(*) as n FROM anomalies WHERE opened_at = ?', [nowIso]);
      const alertsThisTick = await countRows(db, 'SELECT COUNT(*) as n FROM alerts_outbox WHERE ts = ?', [nowIso]);
      const eventsInserted = 'stalled' in ingestResult ? 0 : ingestResult.inserted;
      const rowsWritten =
        eventsInserted +
        snapshotResult.written +
        incidentsThisTick + // integrity_incidents opened this tick (collector_error, R0, rebaseline)
        anomaliesThisTick + // anomalies opened this tick (R1-R5)
        (gapDeclared ? 1 : 0) + // the gaps row itself (no ts/opened_at column to query by)
        alertsThisTick +
        1; // this tick's own ticks row, inserted next

      const durationMs = Date.now() - start;
      const subrequests = getSubrequests();
      noteParts.push(budgetNote(durationMs));
      const note = noteParts.join('; ');
      const anchorBlock = Number(anchors.anchor.number);

      await db
        .prepare('INSERT INTO ticks (ts, anchor_block, ok, duration_ms, subrequests, rows_written, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(nowIso, anchorBlock, ok ? 1 : 0, durationMs, subrequests, rowsWritten, note)
        .run();

      // 12. The /status page's daily counters, after the ticks row they mirror. recordTickStatus
      // never throws, so a missing table cannot turn this finished tick into a failed one.
      await recordTickStatus(db, nowIso, ok ? 'ok' : 'not-ok');

      return { ok, anchorBlock, note, durationMs, subrequests, rowsWritten };
    } catch (e) {
      // Exception-safety backstop: a D1 disconnect or any other unexpected throw from steps 2-11
      // lands here. rowsWritten is unknowable (partial writes may have landed), so it is reported as
      // 0. The note is built from the outer `noteParts`, so diagnostics pushed before the throw
      // survive. `recordTickFailure` runs `deadman`/`flushAlerts` too, as on every failure path.
      const durationMs = Date.now() - start;
      const subrequests = getSubrequests();
      noteParts.push(`tick body failed: ${e instanceof Error ? e.message : String(e)}`);
      noteParts.push(budgetNote(durationMs));
      const note = noteParts.join('; ');
      const anchorBlock = Number(anchors.anchor.number);
      await recordTickFailure(db, env, nowIso, note, { anchorBlock, durationMs, subrequests, rowsWritten: null });
      return { ok: false, anchorBlock, note, durationMs, subrequests, rowsWritten: 0 };
    }
  });
}

/**
 * Shared production-tick path (`makeClients` + `runTick`) used by both the cron `scheduled` handler
 * and the `/__tick` manual-trigger handler, so there is one implementation of how a production tick
 * runs. A `makeClients` failure (e.g. ANCHOR_MODE=alchemy-finalized with no ALCHEMY_KEY) records a
 * `ticks` row and returns cleanly.
 */
async function runProductionTick(env: Env, nowIso: string, options: TickOptions = {}): Promise<TickResult> {
  let clients: Clients;
  try {
    clients = makeClients(env);
  } catch (e) {
    // No chain client at all this tick: record it and return cleanly.
    const note = `makeClients failed: ${e instanceof Error ? e.message : String(e)}`;
    await recordTickFailure(env.DB, env, nowIso, note);
    return { ok: false, anchorBlock: null, note, durationMs: 0, subrequests: 0, rowsWritten: 0 };
  }

  // Backstop: runTick's own try/catch should already prevent a throw, but this path must never throw.
  try {
    return await runTick(env.DB, clients, env, nowIso, undefined, options);
  } catch (e) {
    const note = `runTick threw unexpectedly: ${e instanceof Error ? e.message : String(e)}`;
    await recordTickFailure(env.DB, env, nowIso, note);
    return { ok: false, anchorBlock: null, note, durationMs: 0, subrequests: 0, rowsWritten: 0 };
  }
}

/**
 * Shared guard for every `/__*` ops route, so behavior is identical across routes. An unset
 * `env.DEBUG_TRIGGER_TOKEN` or a missing/mismatched `Authorization` header fails; the caller turns
 * that into a bare 404.
 */
function isAuthorized(request: Request, env: Env): boolean {
  const expected = env.DEBUG_TRIGGER_TOKEN;
  const provided = request.headers.get('Authorization');
  return !!expected && provided === `Bearer ${expected}`;
}

type ProbeResult =
  | { status: number; contentType: string | null; bodyHead: string; parsedOk: boolean }
  | { error: string };

type RawRpcCall = { ok: true; response: Response; text: string } | { ok: false; error: string };

/**
 * A single raw (non-viem) JSON-RPC POST against `rhRpc`, for `/__probe`. Production ingest stalls with
 * "Cannot read properties of undefined (reading 'error')", suspected to be viem's batch-response
 * mapping choking on a non-JSON body (a Cloudflare challenge page); a raw `fetch` shows what the edge
 * returns. Never throws: any failure is reported as `{ok: false, error}`.
 */
async function rawRpcCall(rhRpc: string, body: unknown, extraHeaders: Record<string, string>): Promise<RawRpcCall> {
  try {
    const response = await fetch(rhRpc, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { ok: true, response, text };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Reduces a `RawRpcCall` to the `/__probe` response shape: `{status, contentType, bodyHead,
 * parsedOk}` on success, `{error}` on a caught failure — never throws either way. */
function summarizeProbe(call: RawRpcCall): ProbeResult {
  if (!call.ok) return { error: call.error };
  let parsedOk = true;
  try {
    JSON.parse(call.text);
  } catch {
    parsedOk = false;
  }
  return {
    status: call.response.status,
    contentType: call.response.headers.get('Content-Type'),
    // First 160 chars of the raw body; the response's `JSON.stringify` escapes it.
    bodyHead: call.text.slice(0, 160),
    parsedOk,
  };
}

// Fallback block for probe 4 when probe 1 fails or does not parse. This route is diagnostic only, so
// an approximately recent block is enough to exercise a real eth_getLogs call.
const PROBE_FALLBACK_RECENT_BLOCK = 21_000_000n;

/**
 * Runs the four `/__probe` diagnostics sequentially, each independently caught (see `rawRpcCall`'s
 * doc comment) — a failure in one never prevents the others from running or reporting.
 */
async function runRpcProbes(rhRpc: string): Promise<Record<string, ProbeResult>> {
  const single = await rawRpcCall(rhRpc, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }, {});

  const batch = await rawRpcCall(
    rhRpc,
    [
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      { jsonrpc: '2.0', id: 2, method: 'eth_chainId', params: [] },
    ],
    {}
  );

  const singleUa = await rawRpcCall(
    rhRpc,
    { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
    { 'User-Agent': 'pegproof-collector/1.0 (+https://github.com/xplowdie/pegproof)' }
  );

  // Derive `latest` from probe 1 when it parsed; otherwise use PROBE_FALLBACK_RECENT_BLOCK.
  let latest = PROBE_FALLBACK_RECENT_BLOCK;
  if (single.ok) {
    try {
      const parsed = JSON.parse(single.text) as { result?: unknown };
      if (typeof parsed.result === 'string') latest = BigInt(parsed.result);
    } catch {
      // Malformed/non-JSON body: keep the fallback (the failure this route exists to surface).
    }
  }
  const fromBlock = latest > 6000n ? latest - 6000n : 0n;
  const addresses = REGISTRY.slice(0, 5).map((e) => e.address);

  const logsFiltered = await rawRpcCall(
    rhRpc,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getLogs',
      params: [
        {
          address: addresses,
          topics: [TRANSFER_TOPIC, ZERO_TOPIC],
          fromBlock: '0x' + fromBlock.toString(16),
          toBlock: '0x' + latest.toString(16),
        },
      ],
    },
    {}
  );

  return {
    single: summarizeProbe(single),
    batch: summarizeProbe(batch),
    'single-ua': summarizeProbe(singleUa),
    'logs-filtered': summarizeProbe(logsFiltered),
  };
}

/**
 * Ingest relay (`/__ingest/next`, `/__ingest`). The public RH RPC rate-limits `eth_getLogs` from
 * Cloudflare Workers' shared egress IPs almost permanently (see ingest.ts), stalling `ingest()`, while
 * the same RPC works from a residential or GitHub-runner IP. An external client
 * (collector/scripts/ingest-relay.mjs) fetches from `RPC_URL` exactly what this worker tells it to and
 * POSTs the raw logs back; addresses, topics, chunk size and the cursor stay server-side. Same
 * guard (`isAuthorized`) as every other `/__*` route.
 */


/**
 * GET /__ingest/next: tells the relay client what to fetch, in the shape a normal tick's `ingest()`
 * would fetch for its next chunk. Block numbers (`fromBlock`, `toBlock`, `anchor.number`) are decimal
 * strings since a bigint does not survive `JSON.stringify`. `addresses`/`queries` come from
 * `buildTokenByAddr` and match `buildChunkQueries`' four topic-filtered queries (mints,
 * burns, from-treasury, to-treasury; the last two omitted when no token has a treasury).
 *
 * Responses:
 *   - no `cursors` row: `{"noCursor": true}`. Only the scheduled tick initializes the cursor.
 *   - cursor at or past the anchor: `{"upToDate": true, "cursor": <n>}`.
 *   - otherwise `{"upToDate": false, "fromBlock", "toBlock", "anchor", "addresses", "queries",
 *     "discoveryQuery"}`; `discoveryQuery` is a separate address-unscoped query the client runs
 *     without the `addresses` filter, or `null` when there are no treasury topics.
 *
 * `?max_blocks=N` is the server-side half of the relay's halving retry (see `fetchChunk` in
 * ingest-relay.mjs). The chunk size is `min(N, MAX_CHUNK_BLOCKS)` for a valid positive integer `N`,
 * else `MAX_CHUNK_BLOCKS`; a malformed hint never 400s, since it is a hint, not a structural field.
 * Chunk size is a server decision, so after a deterministic "too many logs" error the relay retries
 * against a smaller server-chosen chunk instead of the same too-wide range.
 *
 * The whole handler body runs in one try/catch: the cursor `SELECT` and `buildTokenByAddr` (which
 * does D1 writes via `seedTokens`) can fail too. Any failure is a 503 `{"error": <message>}` rather
 * than a throw. One status for both failure classes (chain RPC, D1) is deliberate: the route takes no
 * body, so there is no malformed-client-input class to distinguish with a 4xx.
 */
/**
 * Effective chunk size for one `GET /__ingest/next`. `maxBlocksParam` is the raw `?max_blocks=` value
 * or `null`. A valid positive integer is clamped to `MAX_CHUNK_BLOCKS`: this route only narrows the
 * default and never exceeds what POST /__ingest enforces. Anything else falls back to
 * `MAX_CHUNK_BLOCKS`. Exported for direct testing.
 */
export function resolveChunkSize(maxBlocksParam: string | null): bigint {
  if (maxBlocksParam === null) return MAX_CHUNK_BLOCKS;
  let requested: bigint;
  try {
    requested = BigInt(maxBlocksParam);
  } catch {
    return MAX_CHUNK_BLOCKS; // non-numeric -- ignore, fall back to default
  }
  if (requested <= 0n) return MAX_CHUNK_BLOCKS; // non-positive -- ignore, fall back to default
  return requested < MAX_CHUNK_BLOCKS ? requested : MAX_CHUNK_BLOCKS;
}

async function handleIngestNext(env: Env, maxBlocksParam: string | null = null): Promise<Response> {
  try {
    const clients: Clients = makeClients(env);
    const anchors = await resolveAnchors(clients);

    const cursorRow = await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first<{ last_block: number }>();
    if (!cursorRow) {
      return jsonResponse({ noCursor: true });
    }

    const cursor = BigInt(cursorRow.last_block);
    if (cursor >= anchors.anchor.number) {
      return jsonResponse({ upToDate: true, cursor: cursorRow.last_block });
    }

    // No tick nowIso on this HTTP path; see ensureTokenIdByAddr for the consequence of wall-clock time.
    const tokenByAddr = await buildTokenByAddr(env.DB, new Date().toISOString());
    const { addresses, treasuryTopics, queries } = buildChunkQueries(tokenByAddr);

    const fromBlock = cursor + 1n;
    const chunkSize = resolveChunkSize(maxBlocksParam);
    const maxChunkTo = fromBlock + chunkSize - 1n;
    const toBlock = maxChunkTo < anchors.anchor.number ? maxChunkTo : anchors.anchor.number;

    // Registry growth discovery (see `discovery_candidates` in schema.sql): a fifth query, address-
    // unscoped, since it must catch mints from contracts not yet tracked. Topics are
    // [TRANSFER, ZERO32, treasuryTopics]: a mint to an address the registry already recognizes as an
    // emission/redemption address (how GLD/SHY were found: same treasury, new token contract). It is
    // a separate field because it has no shared address list; the relay client runs it as its own
    // eth_getLogs call with `address` omitted. `null` when there are no treasury topics.
    const discoveryQuery = treasuryTopics.length > 0 ? { topics: [TRANSFER_TOPIC, ZERO_TOPIC, treasuryTopics] } : null;

    return jsonResponse({
      upToDate: false,
      fromBlock: fromBlock.toString(),
      toBlock: toBlock.toString(),
      anchor: { number: anchors.anchor.number.toString(), hash: anchors.anchor.hash },
      addresses,
      queries,
      discoveryQuery,
    });
  } catch (e) {
    return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 503);
  }
}

interface ParsedIngestChunk {
  fromBlock: bigint;
  toBlock: bigint;
  toBlockHash: string;
  /** Logs from tracked REGISTRY tokens: the only ones handed to writeChunk. */
  logs: RawLog[];
  /** Well-formed logs from any other address, at most MAX_DISCOVERY_LOGS_PER_CHUNK: only for
   * recordDiscoveryCandidates, never written as events. */
  discoveryLogs: RawLog[];
}

/**
 * Defensive cap on POST `/__ingest`'s `logs` length: only the block range is otherwise capped
 * (`MAX_CHUNK_BLOCKS`), and a legitimate <=6000-block chunk returns a handful of logs (1-4 was typical
 * in production; see ingest.ts). It bounds the `db.batch()` a `DEBUG_TRIGGER_TOKEN` holder could
 * otherwise inflate.
 */
const MAX_LOGS_PER_CHUNK = 5000;

/**
 * Separate cap on logs from untracked addresses (GET `/__ingest/next`'s address-unscoped
 * `discoveryQuery` returns logs from any contract on the chain). Anyone can emit those, so exceeding
 * it truncates instead of rejecting: a rejection would stall the relay at that block forever.
 * Legitimate discovery is a handful of mints per chunk.
 */
const MAX_DISCOVERY_LOGS_PER_CHUNK = 500;

/** Lower-cased addresses of the tracked REGISTRY tokens: the logs POST `/__ingest` validates strictly. */
const TRACKED_TOKEN_ADDRESSES = new Set(REGISTRY.map((e) => e.address.toLowerCase()));

/** Whether a POST-body log entry claims a tracked token's address (anything else is a foreign log). */
function isTrackedTokenEntry(x: unknown): boolean {
  if (typeof x !== 'object' || x === null) return false;
  const address = (x as Record<string, unknown>).address;
  return typeof address === 'string' && TRACKED_TOKEN_ADDRESSES.has(address.toLowerCase());
}


/**
 * Validates the untrusted POST `/__ingest` body before any write. Every failure returns the
 * `Response` to send (a 4xx, or the 409 "stale" case) and writes nothing.
 *
 * Logs are split by address. A log claiming a tracked REGISTRY token's address is validated strictly
 * and counts toward MAX_LOGS_PER_CHUNK: any malformed one rejects the whole chunk, as before, so the
 * cursor never advances past a tracked log it could not write. Every other log (the discovery query's,
 * from any contract) is dropped silently when malformed or out of range, and truncated at
 * MAX_DISCOVERY_LOGS_PER_CHUNK: it never touches the cursor and is never written as an event, so
 * dropping it cannot make the cursor skip a tracked log. A non-object entry still rejects the chunk:
 * eth_getLogs never returns one, so it means a broken client, not an on-chain log. `toBlock <= current anchor`
 * is not re-verified, since that would cost an RPC call this handler is meant to avoid; contiguity
 * with the cursor is enough.
 */
function parseIngestPostBody(raw: unknown, cursor: bigint): ParsedIngestChunk | Response {
  if (typeof raw !== 'object' || raw === null) {
    return jsonResponse({ error: 'body must be a JSON object' }, 400);
  }
  const body = raw as Record<string, unknown>;

  if (typeof body.fromBlock !== 'string' || typeof body.toBlock !== 'string' || typeof body.toBlockHash !== 'string') {
    return jsonResponse({ error: 'fromBlock, toBlock, toBlockHash must be strings' }, 400);
  }

  let fromBlock: bigint;
  let toBlock: bigint;
  try {
    fromBlock = BigInt(body.fromBlock);
    toBlock = BigInt(body.toBlock);
  } catch {
    return jsonResponse({ error: 'fromBlock/toBlock must be decimal integers' }, 400);
  }

  // A stale range gets a distinct 409 (not a generic 400) so the client re-GETs instead of treating
  // it as malformed.
  if (fromBlock !== cursor + 1n) {
    return jsonResponse({ stale: true, cursor: Number(cursor) }, 409);
  }

  if (toBlock < fromBlock || toBlock - fromBlock + 1n > MAX_CHUNK_BLOCKS) {
    return jsonResponse({ error: `chunk too large: max ${MAX_CHUNK_BLOCKS} blocks` }, 400);
  }

  if (!Array.isArray(body.logs)) {
    return jsonResponse({ error: 'logs must be an array' }, 400);
  }
  let trackedCount = 0;
  for (const entry of body.logs) {
    if (typeof entry !== 'object' || entry === null) {
      return jsonResponse({ error: 'log entry missing/invalid RawLog field(s)' }, 400);
    }
    if (isTrackedTokenEntry(entry)) trackedCount++;
  }
  if (trackedCount > MAX_LOGS_PER_CHUNK) {
    return jsonResponse({ error: `too many logs: max ${MAX_LOGS_PER_CHUNK} per chunk` }, 400);
  }

  const logs: RawLog[] = [];
  const discoveryLogs: RawLog[] = [];
  for (const entry of body.logs) {
    if (!isTrackedTokenEntry(entry)) {
      // Foreign log: kept only if well-formed and in range, up to its own cap; never an error.
      if (discoveryLogs.length >= MAX_DISCOVERY_LOGS_PER_CHUNK) continue;
      if (!isValidRawLogShape(entry)) continue;
      if (blockInRange(entry, fromBlock, toBlock) === null) continue;
      discoveryLogs.push(entry);
      continue;
    }
    if (!isValidRawLogShape(entry)) {
      return jsonResponse({ error: 'log entry missing/invalid RawLog field(s)' }, 400);
    }
    if (blockInRange(entry, fromBlock, toBlock) === null) {
      return jsonResponse({ error: `log blockNumber ${entry.blockNumber} invalid or outside [fromBlock, toBlock]` }, 400);
    }
    logs.push(entry);
  }

  return { fromBlock, toBlock, toBlockHash: body.toBlockHash, logs, discoveryLogs };
}

interface DiscoveryCandidate {
  address: string;
  firstBlock: number;
  lastBlock: number;
  mintCount: number;
}

// Structural validation of an unaddressed log before it counts as a discovery candidate: a real
// 20-byte hex address (`isValidRawLogShape` only guarantees a string) and the shape of every topic
// read here (`topics[2]`, checked before `topicToAddress` slices it).
const DISCOVERY_ADDRESS_FORMAT = /^0x[0-9a-fA-F]{40}$/;
const DISCOVERY_TOPIC_FORMAT = /^0x[0-9a-fA-F]{64}$/;

/** The platform-wide emission set classify()/R2 use (registry.gen.ts, from gen-registry.ts's
 * KNOWN_TREASURY_ADDRESSES). Discovery only means anything for a mint whose recipient is one of
 * these; see isValidDiscoveryLog. */
const DISCOVERY_PLATFORM_TREASURY_SET = new Set(PLATFORM_TREASURY_ADDRESSES.map((a) => a.toLowerCase()));

/**
 * Full validation of a candidate log before it is trusted. Checks, cheapest first: address format,
 * transfer signature (`topics[0]`), from=zero, and `topics[2]` decoding to a known platform emission
 * address (a mint to anything else is not evidence of a missing registry entry). Malformed
 * `topics[2]` would otherwise reach `topicToAddress`'s blind `.slice(-40)` and yield garbage.
 */
function isValidDiscoveryLog(log: RawLog): boolean {
  if (!DISCOVERY_ADDRESS_FORMAT.test(log.address)) return false;
  if (log.topics.length < 3) return false; // isValidRawLogShape already guarantees this upstream — stay defensive regardless
  if (log.topics[0].toLowerCase() !== TRANSFER_TOPIC) return false;
  if (log.topics[1] !== ZERO_TOPIC) return false;
  if (!DISCOVERY_TOPIC_FORMAT.test(log.topics[2])) return false;
  return DISCOVERY_PLATFORM_TREASURY_SET.has(topicToAddress(log.topics[2]));
}

/**
 * Registry growth discovery: groups logs whose `address` is not a known REGISTRY token (the logs
 * `writeChunk` skips) into per-address candidates, UPSERTed into `discovery_candidates` (schema.sql).
 * Only validated mint-to-known-treasury logs count (see `isValidDiscoveryLog`). Only GET
 * `/__ingest/next`'s address-unscoped `discoveryQuery` should hand this an unknown-address log, but
 * the input is untrusted, so it is not assumed.
 *
 * One alert per address, ever, decided atomically by the first write: a batched
 * `INSERT ... ON CONFLICT(address) DO NOTHING` per candidate, whose per-statement `meta.changes`
 * (as in `writeChunk`'s cursor CAS) says whether this call landed a new row (`changes === 1`, it
 * alerts) or the address already existed (`changes === 0`). A check-then-act SELECT would let two
 * overlapping calls both see "not yet known" and both alert. A second batch widens
 * first_block/last_block/mint_count for existing addresses (the claim INSERT must not carry the
 * aggregation, or a new row would double-count its first observation) and queues the alerts. There is
 * no bulk `WHERE address IN (...)`, which would exceed D1's 100-bound-parameter cap on a burst of
 * ~100 new addresses and silently drop the whole step. Severity `'review'`, factual wording
 * ("registry review needed, not a public anomaly"), as for R5 in detect-rules.ts. It deliberately
 * does not use `queueAlert`'s rolling-window dedupe (alerts.ts), which would re-alert every
 * `ALERT_DEDUPE_WINDOW_MS` while the candidate keeps minting.
 *
 * Not called inside `writeChunk`'s `db.batch()`: it is a separate best-effort step, and it never
 * throws; the caller catches and logs, so a bookkeeping failure cannot mask a successful write.
 */
async function recordDiscoveryCandidates(db: D1Database, tokenByAddr: TokenByAddr, logs: readonly RawLog[], nowIso: string): Promise<void> {
  const byAddress = new Map<string, DiscoveryCandidate>();
  for (const log of logs) {
    const address = log.address.toLowerCase();
    if (tokenByAddr.has(address)) continue; // already a known registry token — writeChunk's own path handles it
    if (!isValidDiscoveryLog(log)) continue; // full validation — see isValidDiscoveryLog's own doc comment

    let block: number;
    try {
      block = Number(BigInt(log.blockNumber));
    } catch {
      continue; // malformed — parseIngestPostBody already validates blockNumber upstream; stay defensive regardless
    }

    const existing = byAddress.get(address);
    if (!existing) {
      byAddress.set(address, { address, firstBlock: block, lastBlock: block, mintCount: 1 });
    } else {
      existing.firstBlock = Math.min(existing.firstBlock, block);
      existing.lastBlock = Math.max(existing.lastBlock, block);
      existing.mintCount += 1;
    }
  }
  if (byAddress.size === 0) return;

  const candidates = Array.from(byAddress.values());
  const claimStatements = candidates.map((c) =>
    db
      .prepare(
        `INSERT INTO discovery_candidates (address, first_block, last_block, mint_count, first_seen_at)
           VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(address) DO NOTHING`
      )
      .bind(c.address, c.firstBlock, c.lastBlock, c.mintCount, nowIso)
  );
  const claimResults = await db.batch(claimStatements);

  const followUpStatements: D1PreparedStatement[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const wonClaim = (claimResults[i]?.meta?.changes ?? 0) > 0;
    if (wonClaim) {
      // This INSERT atomically landed the first row for the address, so this call is the only one
      // that alerts (SQLite conflict resolution lets exactly one concurrent INSERT win).
      followUpStatements.push(
        db
          .prepare(
            `INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type, token_id)
               VALUES (?, 'review', ?, 0, 'discovery_candidate', NULL)`
          )
          .bind(
            nowIso,
            `potential new token contract discovered: ${c.address} — ${c.mintCount} mint(s) to a known ` +
              `treasury address in blocks [${c.firstBlock}, ${c.lastBlock}] — registry review needed, not a public anomaly`
          )
      );
    } else {
      // Already claimed (an earlier tick, or a concurrent caller): widen the existing row.
      followUpStatements.push(
        db
          .prepare(
            `UPDATE discovery_candidates SET
               first_block = MIN(first_block, ?),
               last_block = MAX(last_block, ?),
               mint_count = mint_count + ?
             WHERE address = ?`
          )
          .bind(c.firstBlock, c.lastBlock, c.mintCount, c.address)
      );
    }
  }
  if (followUpStatements.length > 0) await db.batch(followUpStatements);
}

/**
 * POST /__ingest: the relay client hands back the raw logs it fetched for the range from GET
 * `/__ingest/next`. No RPC calls here: `writeChunk` (ingest.ts) is the write path a normal tick's
 * `ingest()` uses, so events/cursor semantics (dedupe on `(transactionHash, logIndex)`, `INSERT OR
 * IGNORE` backstop, atomic cursor advance) are identical.
 *
 * Everything from the cursor read onward runs in one try/catch as defense in depth: the validation
 * in `parseIngestPostBody`/`isValidRawLogShape` covers fields that reach an unconditional
 * `BigInt(...)`/`.slice(...)` in `writeChunk`, but nothing may escape a `fetch()` handler as a raw
 * exception.
 */
async function handleIngestPost(request: Request, env: Env): Promise<Response> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonResponse({ error: 'invalid JSON body' }, 400);
  }

  try {
    const cursorRow = await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first<{ last_block: number }>();
    if (!cursorRow) {
      // No cursor row (GET /__ingest/next would report {noCursor: true}): a defensive path for a race
      // or misbehaving caller. Reuses the "stale" shape (cursor: null) so the client re-GETs and stops.
      return jsonResponse({ stale: true, cursor: null }, 409);
    }
    const cursor = BigInt(cursorRow.last_block);

    const parsed = parseIngestPostBody(raw, cursor);
    if (parsed instanceof Response) return parsed;

    // No tick nowIso on this HTTP path; see ensureTokenIdByAddr.
    const tokenByAddr = await buildTokenByAddr(env.DB, new Date().toISOString());
    const writeResult = await writeChunk(env.DB, tokenByAddr, parsed.logs, parsed.fromBlock, parsed.toBlock, parsed.toBlockHash);

    // Discovery runs even when writeResult.conflict: the events in parsed.logs land in the same batch
    // either way, and only the cursor advance is guarded. Best-effort, so a bookkeeping failure never
    // turns a successful write into a reported error.
    try {
      await recordDiscoveryCandidates(env.DB, tokenByAddr, parsed.discoveryLogs, new Date().toISOString());
    } catch (e) {
      console.error('recordDiscoveryCandidates failed (non-fatal):', e instanceof Error ? e.message : String(e));
    }

    if (writeResult.conflict) {
      // Cursor-write race: the scheduled tick's ingest() advanced the cursor between our read and
      // writeChunk's UPDATE. Re-read it and answer 409 stale so the relay re-GETs. The events in
      // `parsed.logs` still landed; only the cursor advance was rejected.
      const freshCursorRow = await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first<{ last_block: number }>();
      return jsonResponse({ stale: true, cursor: freshCursorRow?.last_block ?? null }, 409);
    }

    return jsonResponse({ inserted: writeResult.inserted, cursor: parsed.toBlock.toString() });
  } catch (e) {
    return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
}

export default {
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    void ctx; // no background work outstanding when this handler returns — everything is awaited
    const nowIso = new Date(event.scheduledTime).toISOString();
    await runProductionTick(env, nowIso, { dispatchRelay: true, robinhoodListFetch: (input, init) => fetch(input, init) });
  },

  /**
   * Seven guarded manual ops routes, all gated by `isAuthorized`: an unset `env.DEBUG_TRIGGER_TOKEN`, a
   * missing/mismatched `Authorization` header, or any other route/method returns a bare 404, never
   * 401/403 (which would confirm a route exists). The token comparison is a plain full-string `===`
   * against `Bearer <token>`; it must compare the full strings, never a prefix.
   *
   * `POST /__tick`: runs one production tick on demand, through the same `runProductionTick` as
   * `scheduled()`. `nowIso` comes from wall-clock `new Date()` because there is no `ScheduledController`
   * here. This is the only place sanctioned to use wall-clock time for a tick's `nowIso` (elsewhere
   * it is `event.scheduledTime` or a test fixture); the drift only affects the hourly snapshot gate's
   * first-slot boundary (snapshots.ts), which does not matter for an on-demand kick.
   *
   * `POST /__probe`: diagnostic for ingest stalling with "Cannot read properties of undefined
   * (reading 'error')" (suspected: the edge's Cloudflare challenge returns non-JSON and crashes viem's
   * batch-response mapping; local workerd never reproduced it). Runs four raw JSON-RPC probes against
   * `env.RH_RPC` (see `runRpcProbes`) and returns each one's `{status, contentType, bodyHead,
   * parsedOk}` or `{error}`. Read-only, no secrets; never throws.
   *
   * `POST /__alert-test`: delivery check for the alert path. Queues one `info` test alert and sends
   * that row to Telegram directly (the capped, oldest-first flush would not reach it behind a
   * backlog). Answers `{credentials, delivered}`; `credentials: false` means TELEGRAM_BOT_TOKEN /
   * TELEGRAM_CHAT_ID are not both set and nothing was sent. Run it once after setting the credentials:
   * `curl -X POST -H "Authorization: Bearer $DEBUG_TRIGGER_TOKEN" https://<worker>/__alert-test`.
   *
   * `GET /__ingest/next` / `POST /__ingest`: the ingest relay (see the doc comment above
   * `handleIngestNext`); this worker keeps all the logic (addresses, topics, chunk sizing, cursor,
   * dedupe, classification, atomic write).
   *
   * `GET /__backfill/next` / `POST /__backfill`: the relay's history backfill lane for tokens new to
   * the registry (history-backfill.ts): the same split, with its own state row per token instead of
   * the cursor, and no detector rows.
   */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    void ctx; // no background work outstanding when this handler returns — everything is awaited
    const url = new URL(request.url);
    const method = request.method;
    const path = url.pathname;

    const isKnownRoute =
      (method === 'POST' && (path === '/__tick' || path === '/__probe' || path === '/__ingest' || path === '/__backfill' || path === '/__alert-test')) ||
      (method === 'GET' && (path === '/__ingest/next' || path === '/__backfill/next'));
    if (!isKnownRoute) {
      return new Response(null, { status: 404 });
    }

    if (!isAuthorized(request, env)) {
      return new Response(null, { status: 404 });
    }

    if (path === '/__alert-test') {
      const result = await sendTestAlert(env.DB, env, new Date().toISOString());
      return new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (path === '/__probe') {
      const probes = await runRpcProbes(env.RH_RPC);
      return new Response(JSON.stringify(probes), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (path === '/__ingest/next') {
      return handleIngestNext(env, url.searchParams.get('max_blocks'));
    }

    if (path === '/__ingest') {
      return handleIngestPost(request, env);
    }

    if (path === '/__backfill/next') {
      return handleBackfillNext(env, url.searchParams.get('max_blocks'));
    }

    if (path === '/__backfill') {
      return handleBackfillPost(request, env);
    }

    // The only sanctioned wall-clock tick nowIso; see the doc comment above.
    const nowIso = new Date().toISOString();
    const result = await runProductionTick(env, nowIso);
    return new Response(
      JSON.stringify({
        ok: result.ok,
        durationMs: result.durationMs,
        subrequests: result.subrequests,
        rowsWritten: result.rowsWritten,
        note: result.note,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  },
};
