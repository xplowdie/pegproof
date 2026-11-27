#!/usr/bin/env -S npx tsx
// One-off historical ledger backfill for a token onboarded AFTER it already had
// on-chain activity (registry/scripts/onboard-tokens.ts lands a token the moment it's discovered,
// but the collector's own `events` table only starts filling in from whatever block the live
// tick/relay cursor happens to be at that moment — everything the token did BEFORE onboarding is
// otherwise a permanent gap in the ledger). This script fills that gap: fetch every Transfer log
// for the token from its CONTRACT DEPLOY BLOCK up to an operator-supplied cutoff (normally the
// collector's current cursor — see USAGE below for why this script never reads that itself),
// classify each log with the SAME logic collector/src/ingest.ts's classify() uses, and generate
// batched `INSERT OR IGNORE INTO events` SQL files for a human operator to apply via
// `wrangler d1 execute --remote` — this script itself NEVER touches D1, remote or local; it only
// reads the public chain RPC and writes local .sql files.
//
// WHY THIS IS SAFE:
//   1. DEDUPE: every generated statement is `INSERT OR IGNORE ... SELECT id, ... WHERE
//      address = ?` keyed by events' own `UNIQUE (tx_hash, log_index)` constraint (schema.sql) —
//      re-applying the same generated file (or a file covering an overlapping range) twice is a
//      genuine no-op, never a duplicate row or a constraint-violation error.
//   2. R0 IS STRUCTURALLY UNAFFECTED: R0 only ever reconciles a PAIR of CONSECUTIVE
//      `balance_snapshots` rows against the `events` between their two blocks (detect-r0.ts's
//      `loadSameEraPair`). A token onboarded today has NO snapshot at all yet until the collector's
//      own next tick writes its first baseline — and every block this script backfills is, by
//      construction, STRICTLY BEFORE that first baseline's block (the backfill's own --to-block
//      cutoff is meant to be at/before "now", and the first baseline can only be written by a tick
//      that runs AFTER this backfill, at whatever block THAT tick observes). There is no snapshot
//      pair for these historical blocks to ever fall between — R0 has literally nothing to
//      reconcile them against, now or later (a baseline is never paired backward against pre-
//      baseline history; see snapshots.ts/detect-r0.ts's own era-isolation rules).
//   3. NO DIRTY MARKERS, DELIBERATELY: this script never writes to `ingest_dirty` — the backfilled
//      rows are NEVER handed to R1-R5 through the normal dirty-triggered detector path. This is
//      intentional, not an oversight: the point of a backfill is a factually complete `events`
//      ledger (for R3's "never-seen address" history, and for anyone reading the raw ledger
//      later) — NOT to retroactively run anomaly detection over an entire token's history in one
//      tick the moment it's first "active" (that would flood `anomalies` with dozens of
//      simultaneous historical-mint detections that were never actually anomalous "this tick",
//      just old). Detectors keep seeing this token's data from the point normal ingestion starts
//      onward, exactly like any other token.
//
// TYPESCRIPT CONVERSION: this file was originally a
// standalone, zero-build `.mjs` run via plain `node`, specifically BECAUSE it could not `import`
// collector/src/ingest.ts's constants without a build step. That constraint produced a real,
// LANDED bug: this file's classify() silently diverged from ingest.ts's real classify() (missing
// the PLATFORM_TREASURY_SET/PLATFORM_REDEMPTION_SET checks), and buildPolicyQueries'
// query union was missing the same platform-wide addresses, for every token that doesn't ALSO
// carry them in its own per-token treasury_addresses/redemption_addresses (12 and 116 of 194
// tokens respectively, measured against registry/data/robinhood-chain.json — including GLD and
// SHY, whose backfill is still pending). classify() ITSELF remains a deliberate, separate
// implementation from ingest.ts's own (see "CLASSIFY() DUPLICATION" below for why, and how drift
// is now caught) — but the two PLATFORM_* ADDRESS CONSTANTS are now imported directly from
// `registry.gen.ts` (the SAME generated file ingest.ts itself imports them from), eliminating the
// possibility of the VALUES drifting again, structurally, rather than patching this one instance.
// `registry.gen.ts` is plain generated data/types (no Workers-only ambient types — `seedTokens`'s
// own `db` param is typed `any`, deliberately, for exactly this reason), so importing from it adds
// no Workers dependency; this script still runs via `npx tsx`, same as every other
// script here (replay-detectors.ts, backfill-buckets.ts, onboard-tokens.ts,
// onboard-discovery.ts), not `node` directly.
//
// CLASSIFY() DUPLICATION (documented, same precedent as attribute-emission.mjs's CHAIN_ID
// constant and ingest-relay.mjs's whole architecture): classify() below is a deliberate SEPARATE
// implementation of ingest.ts's exported classify() (not a direct import of that function itself)
// — kept honest by collector/test/backfill-token-history.test.ts's cross-check test, which imports
// BOTH this file's copy and the real collector/src/ingest.ts module and asserts identical output
// across a case matrix, NOW INCLUDING rows where from/to is a platform
// emission/redemption address with the token's OWN treasuries/redemptions empty — the exact shape
// that let the platform-check omission ship silently before (the old matrix used only invented
// dummy addresses, which structurally could not exercise this path). Any future edit to either
// classify() that isn't mirrored in the other breaks that test loudly, rather than silently
// diverging.
//
// REPAIR (the 300,446-row incident): a prior version of this script's
// fetchLogsForToken ran `topics: [TRANSFER_TOPIC]` scoped only by the token's address — every
// ordinary transfer, not just the shapes the ingest policy (ingest.ts's fetchChunkLogs) actually
// stores. One run against a real, actively-traded token generated 300,446 rows this way; only 627
// were ever policy-consistent and got applied — the other 299,819 were pure noise a human
// operator had to notice and discard. `buildPolicyQueries` (below, next to `addressToTopic`) now
// emits ONLY the same topic-filtered shapes ingest.ts uses (mints, burns, from-union, to-union,
// where "union" is `treasuries ∪ redemptions ∪ PLATFORM_TREASURY_ADDRESSES ∪
// PLATFORM_REDEMPTION_ADDRESSES` — see that function's own doc comment, which records two
// corrections to this repair's own first pass) — a bare unscoped scan is no
// longer reachable from this script at all.
//
// The SAME run also OOM'd: every fetched log, and every generated INSERT statement, accumulated
// in one JS array (`allLogs`, then `statements`) for the ENTIRE token before anything was written
// to disk — for a token with real history this is unbounded memory growth against a script with
// no other size limit. fetchLogsForToken now takes an `onChunk` callback invoked once per fetched
// block-chunk with just THAT chunk's deduped logs; main() classifies and hands them straight to a
// small streaming sink (`makeStatementSink`) that `fs.appendFileSync`s each statement into the
// current output file and rotates to a new one once it hits `--statements-per-file` — the same
// per-file cap `chunkStatements` enforces on a whole array, just applied incrementally so no
// chunk's output needs to survive past its own `onChunk` call. `chunkStatements` itself is
// unchanged (and still covered by its own tests below) — main() no longer calls it directly, but
// nothing about its own pure array-chunking contract needed to change.
//
// USAGE:
//   npx tsx collector/scripts/backfill-token-history.ts \
//     --addresses 0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e,0xbe274710bf3d9567e1b290ef6a5f9f90ca016fd8 \
//     --to-block <the collector cursor's last_block — operator-supplied, see below> \
//     [--from-block <N> — skip the automatic first-activity search, see below] \
//     [--registry-data <path, default ../../registry/data/robinhood-chain.json>] \
//     [--rpc-url <url, default https://rpc.mainnet.chain.robinhood.com>] \
//     [--out-dir <path, default ./backfill-out>] \
//     [--statements-per-file 50] [--max-chunk-blocks 6000] [--pace-ms 300] [--batch] [--dry-run]
//
// BATCH MODE (`--batch`): instead of one token at a time, each policy query is issued ONCE per
// chunk with `address` set to the array of ALL requested tokens (eth_getLogs accepts an address
// array), and each returned log is routed to its token by `log.address` (routeLogsByAddress) into
// that token's own sink — output file names stay per token. This cuts getLogs calls by roughly
// the token count, which is what keeps a ~194-token full-history run under the public RPC's
// Cloudflare challenge threshold. The query shapes are only batchable if they are identical for
// every token (mints/burns are address-only; the unions are the platform-wide sets plus each
// token's own lists) — buildBatchQueries verifies that and refuses to run otherwise. Batch mode
// skips the first-activity search and starts at `--from-block` (default 0). `--pace-ms` overrides
// the 300 ms inter-call pause in both modes. A Cloudflare challenge (HTTP 403 "Just a moment...")
// aborts the run with the chunk start block to resume from via `--from-block` — shrinking the chunk
// would only add traffic. Resuming restarts partNNN numbering at 001, so use a fresh `--out-dir`.
//
// `--to-block` is REQUIRED and never auto-discovered by this script on purpose: reading the live
// `cursors` row means a remote D1 read, and this script's whole job is to stay a pure
// "chain RPC in, local .sql files out" tool with zero D1 interaction of its own, remote or
// otherwise — the operator supplies the cutoff (e.g. from `wrangler d1 execute pegproof --remote
// --command "SELECT last_block FROM cursors"`, run separately, by them).
//
// `--from-block` is OPTIONAL: when omitted, this script searches for the token's true first-ever
// Transfer log (findActivityStartBlock) — verified correct, but for a token with real historical
// transfer volume this can be FAR earlier than whatever recent activity actually prompted the
// backfill (a live check against GLD found first activity ~23 MILLION blocks before its own
// 36-hour minting-wave discovery window — real trading history the address apparently already
// had). Pass `--from-block` (e.g. a known recent mint's block, minus a margin — the suggested
// alternative) to bound the backfill to just the window you actually care about instead
// of the token's entire transfer history.
//
// APPLYING THE OUTPUT (operator's job, NOT run by this script): for each generated file, in
// order:
//   wrangler d1 execute <db> --remote --file=<out-dir>/<address>-partNNN.sql
//
// MANDATORY FINAL STEP, EVERY TIME — after applying the
// SQL above, re-run:
//   npx tsx collector/scripts/backfill-buckets.ts --dump <a FRESH events dump, taken AFTER this
//     backfill's SQL is applied> --out-dir <dir>
// WHY THIS IS NOT OPTIONAL: this script writes to `events` only — see WHY THIS IS SAFE, point 3,
// above — deliberately never `ingest_dirty`. collector/src/materialize.ts's phase 1 (bucket
// recompute) is entirely queue-driven, so backfilled rows never reach `events_buckets` on their
// own; the blocks this script backfills also sit below the collector's live cursor, so no future
// tick ever marks them dirty either. Skip this step and the newly onboarded token can publish
// `ledger_coverage_7d='complete'` (that figure is capped only by the unprocessed `ingest_dirty`
// queue tail — backfilled rows never touch it) alongside `events_24h`/`events_7d` counts that are
// silently short of its real historical activity: a WRONG public fact, not merely a stale one.
//
// Node >=20, run via `npx tsx` (matching the other scripts here) — no external npm
// dependency of its own beyond the tsx runner and this repo's own generated registry.gen.ts.

import { readFile, mkdir } from 'node:fs/promises';
import { writeFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PLATFORM_TREASURY_ADDRESSES, PLATFORM_REDEMPTION_ADDRESSES } from '../src/registry.gen.js';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const ZERO_TOPIC = '0x' + '0'.repeat(64);
// Mirrors collector/src/ingest.ts's MAX_CHUNK_BLOCKS — same reasoning (RPC getLogs range/log-count
// limits), same value, so this script inherits the already-measured-safe default.
const DEFAULT_MAX_CHUNK_BLOCKS = 6000n;
const DEFAULT_STATEMENTS_PER_FILE = 50;
// findActivityStartBlock's initial galloping-search step size: the first probe checks
// [lowFloor, lowFloor + this], doubling on each miss. 2,000,000 blocks is roughly ~2-3 days at
// this chain's observed ~855,000 blocks/day cadence (detect-rules.ts's R5 window comment) — sized
// so a token deployed anywhere in the last few days (the common case for a freshly-discovered
// listing) resolves in very few doublings. Width-safety for the resulting queries (which can grow
// arbitrarily wide as the search converges near toBlock) is handled separately, transparently, by
// robustHasActivityInRange's own SAFE_QUERY_WIDTH_BLOCKS pre-split — this constant is purely a
// search-convergence tuning knob, not a safety bound.
const DEFAULT_INITIAL_WINDOW_BLOCKS = 2_000_000n;
// Paces EVERY chain RPC call (not just retries) — this script issues far more RPC calls in a row
// than ingest-relay.mjs's steady-state traffic (a full binary search + potentially hundreds of
// history chunks for one token), and this project has repeatedly measured the RH public RPC
// throttling bursty traffic from a single caller (429s) — pacing is cheap insurance for a one-off
// script where wall-clock time is not a constraint.
const DEFAULT_PACE_MS = 300;
let paceMs = DEFAULT_PACE_MS; // set from --pace-ms in main()

// Mirror of the platform-wide checks: the SAME VETTED address sets ingest.ts's classify()
// consults unconditionally (collector/src/ingest.ts's own PLATFORM_TREASURY_SET/
// PLATFORM_REDEMPTION_SET, generated by gen-registry.ts from KNOWN_TREASURY_ADDRESSES/
// KNOWN_REDEMPTION_ADDRESSES) — precomputed once, module-level, exactly like ingest.ts does.
const PLATFORM_TREASURY_SET = new Set(PLATFORM_TREASURY_ADDRESSES.map((a) => a.toLowerCase()));
const PLATFORM_REDEMPTION_SET = new Set(PLATFORM_REDEMPTION_ADDRESSES.map((a) => a.toLowerCase()));

/** The shape of a raw `eth_getLogs` result entry this script needs — deliberately a small LOCAL
 * type, not imported from collector/src/ingest.ts's own (structurally identical) `RawLog`: that
 * file also declares functions typed against Workers-only ambient types (`D1Database`), which this
 * plain-node script's own typecheck graph (and the repo-root suite that transitively typechecks
 * it via test/backfill-sink.test.ts) has no reason to need to resolve. */
export interface RawLog {
  address: string;
  blockHash: string;
  blockNumber: string;
  data: string;
  logIndex: string;
  topics: string[];
  transactionHash: string;
}

interface RegistryRecord {
  address: string;
  ticker: string;
  treasury_addresses?: string[];
  redemption_addresses?: string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let chainCalledOnce = false;
/** Paces consecutive chain RPC calls paceMs apart — mirrors ingest-relay.mjs's identical
 * pace() helper (skips the wait before the very first call of the whole run). */
async function pace(): Promise<void> {
  if (chainCalledOnce) await sleep(paceMs);
  chainCalledOnce = true;
}

/** Cloudflare's bot-challenge interstitial in front of the public RPC. NOT a width or rate
 * problem: shrinking the chunk only issues more requests into the challenge, so this must abort the
 * run rather than feed fetchLogsForToken's shrink loop (or rpcCall's retry budget). */
export class CloudflareChallengeError extends Error {}

/** True for an HTTP 403 whose body looks like a Cloudflare challenge page. */
export function isChallengeResponse(status: number, body: string): boolean {
  return status === 403 && /just a moment|cf-chl|challenge-platform|cloudflare/i.test(body);
}

/** The RPC's own range cap ("only 100000 are allowed"): deterministic, so retrying the same
 * width after a backoff is pure waste — the caller's shrink loop is the right response. */
export function isRangeError(e: unknown): boolean {
  return /only 100000 are allowed/i.test(e instanceof Error ? e.message : String(e));
}

async function rpcCallOnce(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
  await pace();
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  if (isChallengeResponse(response.status, text)) {
    throw new CloudflareChallengeError(`${method}: HTTP 403 Cloudflare challenge page ("Just a moment...")`);
  }
  if (response.status === 429) throw new Error(`${method}: HTTP 429 rate limited`);
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}: ${text.slice(0, 200)}`);
  let body: { error?: { code: number; message: string }; result?: unknown };
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${method}: non-JSON response: ${text.slice(0, 200)}`);
  }
  if (body.error) throw new Error(`${method}: RPC error ${body.error.code}: ${body.error.message}`);
  return body.result;
}

function is429(e: unknown): boolean {
  return /429/.test(e instanceof Error ? e.message : String(e));
}

// Two-tier retry, mirroring collector/src/ingest.ts's own is429-aware withRetry — a REAL fix,
// not a style match: an earlier version of this function gave every failure (429 included) the
// same single 5s retry, and fetchLogsForToken's adaptive width-shrink (below) treated a
// still-failing 429 as "range too wide" and kept HALVING the chunk size — which does nothing
// against a rate limit (a frequency problem, not a width problem) and, observed directly against
// the real RH public RPC under this script's own rapid-fire probing, spirals a chunk down to a
// single block while the 429 burst is still ongoing, making zero real progress. 429s now get their
// OWN longer-backoff budget (SLOW_RETRIES x SLOW_DELAY_MS = 72s, sized to outlast the ~75s bursts
// this project has repeatedly measured — see ingest.ts's own module doc comment for the same
// figure) at the SAME chunk width, never triggering the width-shrink logic at all.
const QUICK_RETRIES = 1;
const QUICK_DELAY_MS = 5000;
const SLOW_RETRIES = 4;
const SLOW_DELAY_MS = 18_000;

async function rpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<any> {
  let quickLeft = QUICK_RETRIES;
  let slowLeft = SLOW_RETRIES;
  for (;;) {
    try {
      return await rpcCallOnce(rpcUrl, method, params);
    } catch (e) {
      if (e instanceof CloudflareChallengeError || isRangeError(e)) throw e; // no backoff: see both helpers
      const limited = is429(e);
      const budgetLeft = limited ? slowLeft : quickLeft;
      if (budgetLeft <= 0) throw e;
      if (limited) slowLeft -= 1;
      else quickLeft -= 1;
      const delay = limited ? SLOW_DELAY_MS : QUICK_DELAY_MS;
      const message = e instanceof Error ? e.message : String(e);
      process.stderr.write(`[backfill] ${method} failed (${message}), retrying in ${delay}ms...\n`);
      await sleep(delay);
    }
  }
}

function toHex(n: bigint): string {
  return '0x' + n.toString(16);
}

/** Last 20 bytes of a 32-byte-padded topic, lowercased — same as ingest.ts's topicToAddress. */
function topicToAddress(topic: string): string {
  return ('0x' + topic.slice(-40)).toLowerCase();
}

/** 32-byte left-padded topic value for an address, lowercased — inverse of topicToAddress above,
 * same convention as ingest.ts's own (private) addressToTopic. Exported here because
 * buildPolicyQueries, below, needs it and is itself exported for direct testing. */
export function addressToTopic(addr: string): string {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}

export interface PolicyQuery {
  address: string | string[]; // an array only in batch mode (see buildBatchQueries)
  topics: (string | string[] | null)[];
}

/**
 * Builds the eth_getLogs query SHAPES this script is allowed to fetch — MIRRORS
 * collector/src/ingest.ts's fetchChunkLogs EXACTLY (see that module's own doc comment, "INGEST
 * V2", and its `ingest()`'s own `treasuryTopics` construction): mints, burns, from-union,
 * to-union, where "union" is `treasuries ∪ redemptions ∪ PLATFORM_TREASURY_ADDRESSES ∪
 * PLATFORM_REDEMPTION_ADDRESSES` — NOT two independently-scoped queries, and NOT just the two
 * per-token lists. NEVER a bare `topics: [TRANSFER_TOPIC]` scan (the defect this
 * repairs: an earlier version of fetchLogsForToken did exactly that, scoped only by address, and
 * pulled every ordinary transfer — 300,446 rows for one token, of which only 627 were ever
 * policy-consistent and applied).
 *
 * UNION COMPLETENESS (per-token lists): an earlier version of this function filtered
 * from-query on `treasuries` ONLY and to-query on `redemptions` ONLY — plausible-looking, but
 * NOT what ingest.ts actually does, and a real completeness gap: `classify()`'s precedence
 * (from ∈ treasury -> 'issue'; to ∈ treasury -> 'redeem'; THEN to ∈ redemption -> 'redeem') means
 * a transfer landing ON THE TREASURY ADDRESS ITSELF is a stored `'redeem'` row — ingest.ts's own
 * "to-union" query (topics[2] IN the union) catches this; a redemptions-only to-query does not,
 * for any token whose treasury and redemption addresses differ (true of every token onboarded so
 * far). This is the SAME CLASS of bug as the 300k-noise-row incident this whole repair exists
 * for: the backfill silently diverging from what live ingest actually stores.
 *
 * UNION COMPLETENESS (platform-wide sets): the union above was still missing the
 * PLATFORM_TREASURY_ADDRESSES/PLATFORM_REDEMPTION_ADDRESSES that `classify()` (below) consults
 * UNCONDITIONALLY, regardless of per-token attribution. ingest.ts's own union is built
 * ACROSS THE WHOLE REGISTRY (every tracked token's treasuries+redemptions merged into one topic
 * set), which incidentally includes the platform addresses for the 182/194 tokens that happen to
 * declare them per-token — but for the 12 tokens that DON'T declare the platform treasury address
 * (including GLD and SHY) and the 116 that don't declare the platform redemption address, THIS
 * script — which only ever sees ONE token's own lists — would never even FETCH a log landing on
 * the platform address, let alone misclassify it. Folding the platform constants into the union
 * unconditionally closes this for every token, not just the ones that happen to also self-declare
 * them. If ingest.ts's own union construction (or the platform address sets themselves) ever
 * changes, this function MUST change in lockstep — there is no automated test that catches drift
 * in the QUERY shape the way `classify()`'s cross-check test now does for the CLASSIFICATION
 * outcome (see this file's own "CLASSIFY() DUPLICATION" doc comment).
 *
 * from-union/to-union are OMITTED (never an empty-array topic filter, which would degrade to "any
 * address") only when the union itself is empty — in practice unreachable now that
 * PLATFORM_TREASURY_ADDRESSES/PLATFORM_REDEMPTION_ADDRESSES are always folded in (both are
 * non-empty, generated constants) — but the guard is kept for defensive completeness (e.g. if a
 * future registry generation ever produced empty platform sets, this function still degrades
 * gracefully to mints+burns only rather than emitting an empty-array topic filter).
 *
 * Returns `{ address, topics }` objects (not yet scoped to a block range) — fetchLogsForToken
 * merges in a chunk's own `fromBlock`/`toBlock` before calling `eth_getLogs`. Pure, exported for
 * direct testing.
 */
export function buildPolicyQueries(
  address: string,
  treasuries: readonly string[],
  redemptions: readonly string[]
): PolicyQuery[] {
  const queries: PolicyQuery[] = [
    { address, topics: [TRANSFER_TOPIC, ZERO_TOPIC] }, // mints: from == 0x0
    { address, topics: [TRANSFER_TOPIC, null, ZERO_TOPIC] }, // burns: to == 0x0
  ];
  const unionSet = new Set<string>(
    [...treasuries, ...redemptions, ...PLATFORM_TREASURY_ADDRESSES, ...PLATFORM_REDEMPTION_ADDRESSES].map((a) =>
      a.toLowerCase()
    )
  );
  if (unionSet.size > 0) {
    const unionTopics = Array.from(unionSet).map(addressToTopic);
    queries.push({ address, topics: [TRANSFER_TOPIC, unionTopics] }); // from-union: from IN (treasuries ∪ redemptions ∪ platform sets)
    queries.push({ address, topics: [TRANSFER_TOPIC, null, unionTopics] }); // to-union: to IN (treasuries ∪ redemptions ∪ platform sets)
  }
  return queries;
}

/** One token as batch mode sees it. */
export interface BatchToken {
  address: string;
  treasuries: readonly string[];
  redemptions: readonly string[];
}

/**
 * Batch-mode queries: buildPolicyQueries' shapes once, with `address` = every requested token.
 * Only valid if the shapes are IDENTICAL for every token (mints/burns are address-only; the
 * unions are platform sets ∪ the token's own lists), so this builds each token's queries and
 * throws if any topic filter differs from the first token's, instead of silently fetching a
 * superset or subset for some token. Pure, exported for testing.
 */
export function buildBatchQueries(tokens: readonly BatchToken[]): PolicyQuery[] {
  if (tokens.length === 0) throw new Error('buildBatchQueries: no tokens');
  const per = tokens.map((t) => buildPolicyQueries(t.address, t.treasuries, t.redemptions));
  const shape = (qs: PolicyQuery[]) => JSON.stringify(qs.map((q) => q.topics));
  const ref = shape(per[0]);
  for (let i = 1; i < per.length; i++) {
    if (shape(per[i]) !== ref) {
      throw new Error(
        `batch mode needs identical policy queries for every token, but ${tokens[i].address} differs from ${tokens[0].address} ` +
          `(per-token treasury/redemption addresses outside the platform sets) — run those tokens per-token instead`
      );
    }
  }
  const addresses = tokens.map((t) => t.address.toLowerCase());
  return per[0].map((q) => ({ ...q, address: addresses }));
}

/**
 * Groups one chunk's logs by `log.address` (lowercased). Logs whose address is not in
 * `knownAddresses` (lowercase) are dropped and counted in `unknown` — the caller warns. Pure,
 * exported for testing.
 */
export function routeLogsByAddress(
  logs: readonly RawLog[],
  knownAddresses: ReadonlySet<string>
): { groups: Map<string, RawLog[]>; unknown: number } {
  const groups = new Map<string, RawLog[]>();
  let unknown = 0;
  for (const log of logs) {
    const addr = log.address.toLowerCase();
    if (!knownAddresses.has(addr)) {
      unknown += 1;
      continue;
    }
    const g = groups.get(addr);
    if (g) g.push(log);
    else groups.set(addr, [log]);
  }
  return { groups, unknown };
}

/**
 * classify() — a deliberate SEPARATE implementation of collector/src/ingest.ts's exported
 * classify(), not an import of it (see this file's own module doc comment, "CLASSIFY()
 * DUPLICATION", for why, and how drift is caught). Precedence matches ingest.ts's exactly:
 * mint/burn checks first, regardless of which known address is on the other side;
 * then emission (per-token treasuries OR the platform-wide treasury set) on either side; then
 * redemption (per-token redemptions OR the platform-wide redemption set) on the `to` side, ahead
 * of its own `from`-side fallback.
 *
 * PLATFORM CHECKS: this function was previously missing the
 * PLATFORM_TREASURY_SET/PLATFORM_REDEMPTION_SET checks entirely — a REAL, LANDED bug (it
 * lived in this file, and this file's own header comment falsely claimed
 * byte-for-byte parity with ingest.ts). For any token whose own treasury_addresses/
 * redemption_addresses don't ALSO happen to include the platform-wide addresses (12 and 116 of
 * 194 tokens respectively, including GLD/SHY), a transfer landing on a platform address was
 * classified `'transfer'` here but `'issue'`/`'redeem'` by the real, live ingest.ts — and
 * `'transfer'` rows are both dropped by the ledger write policy and excluded from
 * events_buckets, so a rewritten history from this script would have silently OMITTED real
 * issuance/redemption rows for those tokens. Closed by consulting the SAME two platform sets
 * ingest.ts does, unconditionally, exactly matching its precedence order.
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

/**
 * Finds the EXACT earliest block with any Transfer log for a token — REPLACES an earlier
 * eth_getCode-based binary search this script started with: verified empirically against the
 * real RH public RPC that `eth_getCode` at an arbitrary historical block fails outright
 * ("metadata is not found") — this chain's public RPC has no archive/historical-STATE access
 * (it serves historical state only about 6,000 blocks back; Alchemy is the only validated source
 * of pinned STATE reads). `eth_getLogs` over a block RANGE, by
 * contrast, does NOT require historical state (logs live in block receipts, always servable).
 *
 * Algorithm — classic exponential ("galloping") search followed by binary search, over the
 * injected `hasActivityUpTo(x)` predicate: `(bigint) => Promise<boolean>`, true iff any Transfer
 * log exists for this token at block <= `x`. This predicate is genuinely monotonic in `x` (widening
 * the upper bound can only ever ADD matches, never remove one) — false for every `x` below the
 * token's first-ever event, true for every `x` at or above it — so standard exponential+binary
 * search directly finds the EXACT boundary: if `hasActivityUpTo(mid - 1)` is false and
 * `hasActivityUpTo(mid)` is true, the first event must be exactly at block `mid` (nothing exists
 * below it, and something exists at or below it).
 *
 * (A PRECEDING, INCORRECT version of this function used a sliding, non-overlapping-window
 * predicate instead of a fixed-low-bound one, reasoning that a DENSELY-active token would show
 * "activity" in almost any window overlapping its active period — true, but that observation
 * doesn't invalidate the fixed-low-bound predicate above; it was solving a problem this simpler,
 * textbook formulation never actually had. Caught by re-deriving the monotonicity argument from
 * scratch after a live dry-run against the real, very actively-traded GLD token produced a
 * start-of-history estimate suspiciously close to one edge of the very first probe window.)
 *
 * WIDTH SAFETY IS THE CALLER'S JOB, DELIBERATELY NOT THIS FUNCTION'S: `hasActivityUpTo(x)` for a
 * large `x` means querying a potentially very wide range — this function does not know or care
 * about RPC-level range/result-count limits; see this script's `robustHasActivityInRange` (the
 * real implementation `main()` wires in here) for how a single wide, ambiguous-failure query gets
 * transparently pre-split into safe-sized sub-queries. Keeping that concern OUT of this function
 * keeps the search algorithm itself a plain, verifiably-correct textbook implementation.
 *
 * Pure aside from the injected predicate — directly testable with a mock, no real RPC needed.
 */
export async function findActivityStartBlock(
  hasActivityUpTo: (x: bigint) => Promise<boolean>,
  lowFloor: bigint,
  toBlock: bigint,
  initialStepBlocks: bigint
): Promise<bigint> {
  if (await hasActivityUpTo(lowFloor)) return lowFloor;

  let step = initialStepBlocks;
  let lo = lowFloor;
  let hi = lowFloor + step > toBlock ? toBlock : lowFloor + step;
  while (hi < toBlock && !(await hasActivityUpTo(hi))) {
    lo = hi;
    step *= 2n;
    hi = lo + step > toBlock ? toBlock : lo + step;
  }
  if (!(await hasActivityUpTo(hi))) return hi; // defensive: no activity anywhere up to toBlock

  while (lo + 1n < hi) {
    const mid = lo + (hi - lo) / 2n;
    if (await hasActivityUpTo(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** SQL single-quote escaping (standard: double any embedded `'`). Every value this script ever
 * interpolates is either a decimal/hex string decoded straight from chain data (tx hashes,
 * addresses, block hashes, uint256 values as decimal strings) or a token address — none can
 * contain a `'` in practice, but every string value is still escaped correctly on principle, not
 * by assuming the input shape. The registry ticker is NEVER interpolated into SQL text (not even a
 * comment): it is the token's on-chain symbol(), chosen by whoever deployed the contract. */
function sqlString(s: unknown): string {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/**
 * One `INSERT OR IGNORE INTO events ... SELECT id, ... FROM tokens WHERE address = ?` statement
 * for one classified log. Uses a subquery for `token_id` (rather than a literal numeric id) so
 * this script never needs to know — or read from remote D1 — what numeric id `seedTokens` assigned
 * the token; the statement resolves it itself, against whatever the ALREADY-SEEDED `tokens` table
 * holds by the time this runs (true from the tick right after onboarding, per
 * collector/scripts/onboard-tokens.ts + the next scheduled tick's own seedTokens call). Pure,
 * exported for direct testing.
 */
export function buildInsertStatement(tokenAddress: string, log: RawLog, kind: string): string {
  const from = topicToAddress(log.topics[1]);
  const to = topicToAddress(log.topics[2]);
  const value = BigInt(log.data).toString();
  const block = Number(BigInt(log.blockNumber));
  const logIndex = Number(BigInt(log.logIndex));
  return (
    `INSERT OR IGNORE INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind) ` +
    `SELECT id, ${block}, ${sqlString(log.blockHash)}, ${sqlString(log.transactionHash)}, ${logIndex}, ` +
    `${sqlString(from)}, ${sqlString(to)}, ${sqlString(value)}, ${sqlString(kind)} ` +
    `FROM tokens WHERE address = ${sqlString(tokenAddress.toLowerCase())};`
  );
}

/** Splits `statements` into chunks of at most `perFile` entries — pure, exported for testing. */
export function chunkStatements(statements: readonly string[], perFile: number): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < statements.length; i += perFile) out.push(statements.slice(i, i + perFile));
  return out;
}

// Empirically verified against the real RH public RPC: an EMPTY range this wide (single address,
// no matches) succeeds; the full ~58,000,000-block chain history times out outright. Used as a
// PRE-EMPTIVE split threshold below — a query wider than this is a known timeout risk, so it's
// split before ever being attempted, rather than waiting out a slow doomed round-trip first.
const SAFE_QUERY_WIDTH_BLOCKS = 4_000_000n;

/**
 * Resilient `hasActivityInRange` underlying findActivityStartBlock's `hasActivityUpTo` predicate
 * (`main()` wires `hasActivityUpTo(x) = robustHasActivityInRange(rpcUrl, address, 0n, x)`) —
 * empirically required: a query near the current tip (where a freshly-discovered, actively-traded
 * token's REAL activity lives) can be dense enough to hit the RPC's own "logs matched by query
 * exceeds limit of 10000" cap even over a modest range (measured directly against the real RH
 * public RPC: a 50,000-block window near the tip succeeded; a 200,000-block window there hit the
 * exact-count cap), and a WIDE range (regardless of match density) can time out outright.
 *
 * Two layers of resilience:
 *   1. PRE-EMPTIVE width split: a range wider than `SAFE_QUERY_WIDTH_BLOCKS` is split in half
 *      BEFORE ever being queried — no point paying for a slow, doomed-by-width round-trip first.
 *   2. REACTIVE failure handling, for a range that's already <= that width but still fails:
 *      - "exceeds limit of 10000": UNAMBIGUOUS — this error itself proves activity exists in the
 *        range (you cannot exceed a match-count cap with zero matches) — returns true immediately.
 *      - anything else (timeout, transient network blip): ambiguous — recursively bisects and
 *        OR-combines (checks the lower half first, short-circuiting without ever querying the
 *        upper half if the lower half alone already proves activity). Propagates the real error
 *        only once the range can no longer be halved (a single block) and still fails.
 */
async function robustHasActivityInRange(rpcUrl: string, address: string, from: bigint, to: bigint): Promise<boolean> {
  if (to - from > SAFE_QUERY_WIDTH_BLOCKS) {
    const mid = from + (to - from) / 2n;
    if (await robustHasActivityInRange(rpcUrl, address, from, mid)) return true;
    return robustHasActivityInRange(rpcUrl, address, mid + 1n, to);
  }
  try {
    const logs = (await rpcCall(rpcUrl, 'eth_getLogs', [
      { address, topics: [TRANSFER_TOPIC], fromBlock: toHex(from), toBlock: toHex(to) },
    ])) as RawLog[];
    return logs.length > 0;
  } catch (e) {
    if (e instanceof CloudflareChallengeError) throw e;
    const message = e instanceof Error ? e.message : String(e);
    if (/exceeds limit/i.test(message)) return true;
    if (from >= to) throw e;
    const mid = from + (to - from) / 2n;
    if (await robustHasActivityInRange(rpcUrl, address, from, mid)) return true;
    return robustHasActivityInRange(rpcUrl, address, mid + 1n, to);
  }
}

/**
 * Runs `queries` (buildPolicyQueries' output — never a bare unscoped scan, see this file's own
 * "REPAIR" doc comment) over `[fromBlock, toBlock]`, chunked by `maxChunkBlocks` with the same
 * adaptive shrink-on-failure/grow-on-success behavior the old single-query version had — a chunk
 * whose queries fail outright gets its whole [chunkFrom, chunkTo] width halved and retried, never
 * silently skipped.
 *
 * Per chunk, ALL of `queries` are issued (each its own `rpcCall`, so each keeps its own
 * retry/pace budget) and merged; a log can legitimately match two queries in the same chunk (e.g.
 * a mint — from==0x0 — TO a treasury/redemption address matches both the mints query and the
 * to-union query; the union construction makes this MORE likely than the
 * earlier, narrower-scoped version — see buildPolicyQueries' own doc comment), so the merged set is
 * deduped by `(tx_hash, log_index)` before `onChunk` ever sees it — dedup happens WITHIN this
 * chunk only, never across chunks (chunks don't overlap in block range, so no cross-chunk
 * duplicate is possible).
 *
 * `onChunk(logs, chunkFrom, chunkTo)` is awaited once per successfully-fetched chunk and receives
 * ONLY that chunk's own deduped logs — this function itself never accumulates logs across chunks
 * (no `allLogs` array), which is the other half of this file's "REPAIR" doc comment (the OOM
 * fix): total memory held at any moment is bounded by one chunk's worth of logs, not the token's
 * entire history.
 */
async function fetchLogsForToken(
  rpcUrl: string,
  address: string, // log label only (batch mode passes a summary label); queries carry the real address(es)
  queries: readonly PolicyQuery[],
  fromBlock: bigint,
  toBlock: bigint,
  maxChunkBlocks: bigint,
  onChunk: (logs: RawLog[], chunkFrom: bigint, chunkTo: bigint) => Promise<void>
): Promise<void> {
  let chunkFrom = fromBlock;
  let chunkSize = maxChunkBlocks;
  while (chunkFrom <= toBlock) {
    const chunkTo = chunkFrom + chunkSize - 1n > toBlock ? toBlock : chunkFrom + chunkSize - 1n;
    try {
      const merged: RawLog[] = [];
      for (const query of queries) {
        const logs = (await rpcCall(rpcUrl, 'eth_getLogs', [
          { ...query, fromBlock: toHex(chunkFrom), toBlock: toHex(chunkTo) },
        ])) as RawLog[];
        merged.push(...logs);
      }
      const seen = new Set<string>();
      const deduped: RawLog[] = [];
      for (const log of merged) {
        const key = `${log.transactionHash}|${log.logIndex}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(log);
      }
      process.stdout.write(
        `[backfill] ${address} blocks ${chunkFrom}-${chunkTo}: ${deduped.length} log(s) (${queries.length} quer${queries.length === 1 ? 'y' : 'ies'})\n`
      );
      await onChunk(deduped, chunkFrom, chunkTo);
      chunkFrom = chunkTo + 1n;
      // Recover chunk size gradually after a successful, previously-shrunk chunk — mild, not
      // instant, so a persistently log-dense range doesn't oscillate.
      if (chunkSize < maxChunkBlocks) chunkSize = chunkSize * 2n > maxChunkBlocks ? maxChunkBlocks : chunkSize * 2n;
    } catch (e) {
      if (e instanceof CloudflareChallengeError) {
        throw new Error(
          `${e.message} — ABORTING (shrinking the chunk would only add traffic). Wait a while, then resume with ` +
            `--from-block ${chunkFrom} (chunk starting at ${chunkFrom} was NOT written; use a fresh --out-dir, part numbering restarts at 001)`
        );
      }
      // Adaptive shrink (the escape hatch used elsewhere in this codebase, applied here
      // directly): a chunk that fails outright (RPC log-count/range cap, most likely) gets halved
      // and retried at the SAME fromBlock — never silently skipped. Gives up only once the chunk
      // can't shrink any further (1 block) and still fails, which propagates as a real error.
      if (chunkSize <= 1n) throw e;
      chunkSize = chunkSize / 2n > 0n ? chunkSize / 2n : 1n;
      const message = e instanceof Error ? e.message : String(e);
      process.stderr.write(`[backfill] ${address} chunk starting at ${chunkFrom} failed (${message}) — shrinking to ${chunkSize} blocks and retrying\n`);
    }
  }
}

export interface StatementSink {
  /** Appends `statements` (already classified, for ONE fetched chunk) to the current output
   * file, opening/rotating files as needed — never holds more than the caller's own
   * one-chunk-at-a-time array. */
  append(statements: readonly string[]): void;
  summary(): { filesWritten: number; statementsWritten: number };
}

/**
 * Streams classified INSERT statements straight to disk, rotating to a new output file every
 * `statementsPerFile` statements — the incremental equivalent of `chunkStatements`, applied one
 * chunk's worth of statements at a time instead of to one whole-token array (this file's own
 * "REPAIR" doc comment: the point is that no caller ever needs to hold a whole token's statements
 * in memory to get this same per-file cap). Under `--dry-run`, file/statement COUNTS are still
 * tracked (so the operator still sees how many files/statements WOULD be written) but nothing
 * actually touches disk (`fs.writeFileSync`/`fs.appendFileSync` are both skipped).
 *
 * Exported: this is the other half of the OOM defect this file
 * exists to repair (see the module doc comment's "REPAIR" section) — the streaming/rotation logic
 * itself had zero committed test coverage. Regression-tested directly in the REPO-ROOT suite
 * (`test/backfill-sink.test.ts`), not this file's own `collector/test/` suite: this script is a
 * plain-node CLI tool run via `tsx` (never intended to run under Workers at all), and empirically
 * (probed directly before writing that suite) `@cloudflare/vitest-pool-workers`'s `nodejs_compat`
 * `node:fs` shim is a SANDBOXED/virtual filesystem — a write from inside a pool-workers test
 * round-trips within that same test run but is never actually visible to a process outside it —
 * so it cannot support this suite's own "read the file back from outside, assert
 * rotation/ordering/durability" style of test. The plain-node root suite gives this real disk I/O
 * against a real temp directory.
 */
export function makeStatementSink(
  outDir: string,
  ticker: string,
  address: string,
  statementsPerFile: number,
  dryRun: boolean
): StatementSink {
  // The ticker is the on-chain symbol() (attacker-chosen for any onboarded token): it may carry a
  // newline, `../` or a quote. File names use only its [a-z0-9] characters plus the hex address,
  // the resolved path must stay inside outDir, and the SQL header names the address alone.
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`makeStatementSink: address ${JSON.stringify(address)} is not 0x + 40 hex characters`);
  }
  const addr = address.toLowerCase();
  const tickerSlug = ticker.toLowerCase().replace(/[^a-z0-9]/g, '');
  const resolvedOutDir = path.resolve(outDir);
  let fileIndex = 0;
  let inCurrentFile = 0;
  let currentPath: string | null = null;
  let statementsWritten = 0;

  function openNextFile(): void {
    fileIndex += 1;
    inCurrentFile = 0;
    const fileName = `${tickerSlug ? `${tickerSlug}-` : ''}${addr}-part${String(fileIndex).padStart(3, '0')}.sql`;
    currentPath = path.resolve(resolvedOutDir, fileName);
    if (path.dirname(currentPath) !== resolvedOutDir) {
      throw new Error(`makeStatementSink: ${currentPath} is not directly inside --out-dir ${resolvedOutDir}`);
    }
    if (!dryRun) {
      const header =
        `-- Historical backfill for ${addr} — part ${fileIndex}\n` +
        `-- Apply with: wrangler d1 execute <db> --remote --file=${currentPath}\n` +
        `-- Safe to re-apply (INSERT OR IGNORE on events' UNIQUE(tx_hash, log_index)). No ingest_dirty rows are written — deliberate, see this script's module doc comment.\n\n`;
      writeFileSync(currentPath, header, 'utf8');
    }
  }

  return {
    append(statements: readonly string[]): void {
      for (const stmt of statements) {
        if (currentPath === null || inCurrentFile >= statementsPerFile) openNextFile();
        if (!dryRun) appendFileSync(currentPath as string, stmt + '\n', 'utf8');
        inCurrentFile += 1;
        statementsWritten += 1;
      }
    },
    summary() {
      return { filesWritten: fileIndex, statementsWritten };
    },
  };
}

async function runBatch(
  rpcUrl: string,
  addresses: string[],
  registryData: RegistryRecord[],
  registryDataPath: string,
  startBlock: bigint,
  toBlock: bigint,
  maxChunkBlocks: bigint,
  outDir: string,
  statementsPerFile: number,
  dryRun: boolean
): Promise<void> {
  interface State {
    ticker: string;
    treasuries: string[];
    redemptions: string[];
    sink: StatementSink;
    kindCounts: Record<string, number>;
  }
  const states = new Map<string, State>();
  for (const address of addresses) {
    if (states.has(address)) continue;
    const record = registryData.find((r) => r.address.toLowerCase() === address);
    if (!record) {
      process.stderr.write(`[backfill] SKIP ${address}: not found in ${registryDataPath} — onboard it first (onboard-tokens.ts)\n`);
      continue;
    }
    states.set(address, {
      ticker: record.ticker,
      treasuries: (record.treasury_addresses ?? []).map((a) => a.toLowerCase()),
      redemptions: (record.redemption_addresses ?? []).map((a) => a.toLowerCase()),
      sink: makeStatementSink(outDir, record.ticker, address, statementsPerFile, dryRun),
      kindCounts: {},
    });
  }
  if (states.size === 0) throw new Error('batch mode: none of the requested addresses are in the registry');

  const queries = buildBatchQueries(
    [...states.entries()].map(([address, st]) => ({ address, treasuries: st.treasuries, redemptions: st.redemptions }))
  );
  const known = new Set(states.keys());
  process.stdout.write(
    `[backfill] batch: ${states.size} token(s), ${queries.length} queries per chunk, blocks [${startBlock}, ${toBlock}], pace ${paceMs}ms (first-activity search skipped)\n`
  );

  let unknownLogs = 0;
  await fetchLogsForToken(rpcUrl, `batch(${states.size})`, queries, startBlock, toBlock, maxChunkBlocks, async (logs) => {
    const { groups, unknown } = routeLogsByAddress(logs, known);
    unknownLogs += unknown;
    for (const [address, tokenLogs] of groups) {
      const st = states.get(address)!;
      const statements = tokenLogs.map((log) => {
        const kind = classify(topicToAddress(log.topics[1]), topicToAddress(log.topics[2]), st.treasuries, st.redemptions);
        st.kindCounts[kind] = (st.kindCounts[kind] ?? 0) + 1;
        return buildInsertStatement(address, log, kind);
      });
      st.sink.append(statements);
    }
  });

  if (unknownLogs > 0) {
    process.stderr.write(`[backfill] WARNING: ignored ${unknownLogs} log(s) whose address was not in the requested set\n`);
  }
  process.stdout.write(`[backfill] batch summary${dryRun ? ' (--dry-run, nothing written)' : ''}:\n`);
  for (const [address, st] of states) {
    const { filesWritten, statementsWritten } = st.sink.summary();
    process.stdout.write(
      `[backfill] ${st.ticker} ${address}: ${statementsWritten} statement(s) in ${filesWritten} file(s), kinds ${JSON.stringify(st.kindCounts)}\n`
    );
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getFlag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const addressesArg = getFlag('--addresses');
  const toBlockArg = getFlag('--to-block');
  if (!addressesArg || !toBlockArg) {
    process.stderr.write(
      '[backfill] usage: npx tsx backfill-token-history.ts --addresses 0x..,0x.. --to-block <N> ' +
        '[--from-block <N>] [--registry-data <path>] [--rpc-url <url>] [--out-dir <path>] ' +
        '[--statements-per-file 50] [--max-chunk-blocks 6000] [--pace-ms 300] [--batch] [--dry-run]\n'
    );
    process.exit(1);
  }
  const dryRun = args.includes('--dry-run');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const registryDataPath = getFlag('--registry-data') ?? path.resolve(here, '../../registry/data/robinhood-chain.json');
  const rpcUrl = getFlag('--rpc-url') ?? 'https://rpc.mainnet.chain.robinhood.com';
  const outDir = getFlag('--out-dir') ?? path.resolve(here, '../../backfill-out');
  const statementsPerFile = getFlag('--statements-per-file') ? Number(getFlag('--statements-per-file')) : DEFAULT_STATEMENTS_PER_FILE;
  const toBlock = BigInt(toBlockArg);
  // Operator override for full-history runs: at the default 6000-block chunk a token deployed at
  // launch costs tens of thousands of getLogs calls, enough to trip the public RPC's Cloudflare
  // challenge. The public RPC accepts ranges up to 10M blocks / 10k results, and an over-full
  // chunk already halves itself below, so a wide value here is safe.
  const maxChunkBlocks = getFlag('--max-chunk-blocks') ? BigInt(getFlag('--max-chunk-blocks')!) : DEFAULT_MAX_CHUNK_BLOCKS;
  // Operator override (an alternative to a deploy-block search: "start from a known
  // mint minus a margin") — when given, SKIPS findActivityStartBlock entirely for every address.
  // Real-world finding worth knowing before relying on the automatic search: for a heavily-traded
  // token, "first-ever Transfer log" can sit FAR earlier than the block range implied by whatever
  // recent activity (e.g. "N mints in the last 36h") prompted the backfill in the first place — the
  // address may have carried real transfer volume long before the recent minting wave that got it
  // noticed. The automatic search is CORRECT (finds the true first Transfer, verified against a
  // case matrix — see findActivityStartBlock's own doc comment for the fixed logic bug this
  // replaced) but that correct answer can imply backfilling a much wider, slower range than the
  // operator actually wants. `--from-block` lets the operator bound the window deliberately
  // (e.g. to just the recent listing/minting wave) instead of always taking the literal first-ever
  // block.
  const paceArg = getFlag('--pace-ms');
  if (paceArg !== undefined) {
    const n = Number(paceArg);
    if (!Number.isFinite(n) || n < 0) throw new Error(`--pace-ms must be a non-negative number, got ${paceArg}`);
    paceMs = n;
  }
  const batch = args.includes('--batch');
  const fromBlockOverride = getFlag('--from-block') ? BigInt(getFlag('--from-block') as string) : null;

  const addresses = addressesArg.split(',').map((a) => a.trim().toLowerCase()).filter(Boolean);
  const registryData: RegistryRecord[] = JSON.parse(await readFile(registryDataPath, 'utf8'));

  if (!dryRun) await mkdir(outDir, { recursive: true });

  if (batch) {
    await runBatch(rpcUrl, addresses, registryData, registryDataPath, fromBlockOverride ?? 0n, toBlock, maxChunkBlocks, outDir, statementsPerFile, dryRun);
    return;
  }

  for (const address of addresses) {
    const record = registryData.find((r) => r.address.toLowerCase() === address);
    if (!record) {
      process.stderr.write(`[backfill] SKIP ${address}: not found in ${registryDataPath} — onboard it first (onboard-tokens.ts)\n`);
      continue;
    }
    const treasuries = (record.treasury_addresses ?? []).map((a) => a.toLowerCase());
    const redemptions = (record.redemption_addresses ?? []).map((a) => a.toLowerCase());

    let startBlock: bigint;
    if (fromBlockOverride !== null) {
      startBlock = fromBlockOverride;
      process.stdout.write(`[backfill] ${record.ticker}: using operator-supplied --from-block ${startBlock} (activity search skipped)\n`);
    } else {
      process.stdout.write(`[backfill] ${record.ticker} (${address}): finding first-activity block...\n`);
      startBlock = await findActivityStartBlock(
        (x) => robustHasActivityInRange(rpcUrl, address, 0n, x),
        0n,
        toBlock,
        DEFAULT_INITIAL_WINDOW_BLOCKS
      );
      process.stdout.write(`[backfill] ${record.ticker}: first activity at block ${startBlock} (search floor 0, ceiling ${toBlock}) — pass --from-block to override if this is wider than intended\n`);
    }

    const queries = buildPolicyQueries(address, treasuries, redemptions);
    const hasUnion = treasuries.length > 0 || redemptions.length > 0 || PLATFORM_TREASURY_ADDRESSES.length > 0 || PLATFORM_REDEMPTION_ADDRESSES.length > 0;
    process.stdout.write(
      `[backfill] ${record.ticker}: ${queries.length} polic${queries.length === 1 ? 'y query' : 'y queries'} ` +
        `(mints, burns${hasUnion ? ', from-union, to-union' : ''})\n`
    );

    const sink = makeStatementSink(outDir, record.ticker, address, statementsPerFile, dryRun);
    const kindCounts: Record<string, number> = {};
    let totalLogs = 0;

    await fetchLogsForToken(rpcUrl, address, queries, startBlock, toBlock, maxChunkBlocks, async (logs) => {
      totalLogs += logs.length;
      const statements = logs.map((log) => {
        const from = topicToAddress(log.topics[1]);
        const to = topicToAddress(log.topics[2]);
        const kind = classify(from, to, treasuries, redemptions);
        kindCounts[kind] = (kindCounts[kind] ?? 0) + 1;
        return buildInsertStatement(address, log, kind);
      });
      sink.append(statements);
    });

    process.stdout.write(
      `[backfill] ${record.ticker}: ${totalLogs} total policy-matched log(s) across [${startBlock}, ${toBlock}] — classified ${JSON.stringify(kindCounts)}\n`
    );

    const { filesWritten, statementsWritten } = sink.summary();
    if (dryRun) {
      process.stdout.write(`[backfill] ${record.ticker}: --dry-run, no files written (${statementsWritten} statement(s) across ${filesWritten} file(s) would be written)\n`);
    } else {
      process.stdout.write(`[backfill] ${record.ticker}: wrote ${filesWritten} file(s) (${statementsWritten} statement(s), <=${statementsPerFile}/file) to ${outDir}\n`);
    }
  }
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((e) => {
    process.stderr.write(`[backfill] ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
