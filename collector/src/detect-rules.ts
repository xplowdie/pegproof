import { PLATFORM_REDEMPTION_ADDRESSES } from './registry.gen.js';
import { mintOutsideEmission, PLATFORM_TREASURY_SET } from './emission-set.js';

export { mintOutsideEmission };
import { sameEraPair } from './detect-r0.js';
import { D1_IN_CLAUSE_BATCH, chunkArray } from './d1-batch.js';

/**
 * R1-R5 behavioral anomaly detectors over a token's newly-ingested events, plus the multiplier-decrease
 * check over consecutive snapshots (R4). Shadow mode: every row written here is born `detected` or
 * `needs_review`; moving a row to `confirmed`/`published` is manual.
 *
 * `runRules(db, tokenId, newEvents, latestSnapshot, tokenMeta, nowIso)`: `nowIso` comes from the caller
 * (like snapshots.ts, gaps.ts, detect-r0.ts), and `tokenMeta = {decimals, emission, treasuries}` is the
 * registry metadata R1/R2/R3/R5 need and `newEvents` cannot supply.
 *
 * `newEvents` are the structured objects ingest.ts builds before its INSERT OR IGNORE INTO events, not
 * rows re-read from D1. By the time this module runs they are already in `events`, so a D1 query for
 * history includes the candidate's own row and anything else from the same tick. Each rule that
 * queries D1 for context (R1 history, R3 never-seen, R5 mint count) excludes or orders around the
 * candidate itself; see each rule's doc comment.
 *
 * `newEvents` is deduped by (`tx_hash`,`log_index`) first, so a re-passed event (e.g. a retried batch)
 * cannot be double-counted by R1/R3/R5 or double-written by R2/R4.
 */

/** Event kinds R1 evaluates. Exported so the replay harness (collector/scripts/replay-detectors.ts)
 * filters dump rows the same way instead of keeping a second copy of the set. */
export const R1_KINDS = new Set(['issue', 'redeem', 'mint', 'burn']);

// Platform-wide vetted sets (see ingest.ts's classify()). R2 consults them for every token on top of the
// token's own attribution: the shared redemption address had not crossed the per-token ≥95%/≥10-mints
// attribution threshold for some tokens, which produced 67 needs_review rows over 3.5h on 9 tokens.
const PLATFORM_REDEMPTION_SET = new Set(PLATFORM_REDEMPTION_ADDRESSES.map((a) => a.toLowerCase()));

/** 1 whole token in raw base units: the absolute floor R1 never drops below, however small 0.5% of
 * circulating supply is. A shadow-phase calibration target, to revisit once real magnitudes are seen. */
const R1_FLOOR_TOKENS = 1n;
const R1_Z_THRESHOLD = 3;

/**
 * Minimum history size for R1's z-score. Exported so the replay harness shares the gate with the worker.
 * A calibration target like R1_FLOOR_TOKENS/R1_FLOOR_MULTIPLIER: the rate contract (≤50 R1 signals over a
 * shadow week, ≤1/token/day average) is the target and these constants are checked against it.
 */
export const R1_HISTORY_MIN_N = 50;

/**
 * Calibration target, exported for the same reason as R1_HISTORY_MIN_N. r1Evaluate's floor is
 * `max(R1_FLOOR_TOKENS·10^decimals, R1_FLOOR_MULTIPLIER × the largest value this (token,kind)
 * population has produced)`, on top of the circulating-supply floor runR1 applies upstream.
 *
 * Popoviciu's inequality bounds variance by (max-min)²/4, so for any non-negative history
 * std <= max/2 and mean + R1_Z_THRESHOLD·std <= 2.5·max < 3·max. A candidate clearing the
 * R1_FLOOR_MULTIPLIER×max floor therefore always has z > R1_Z_THRESHOLD (std===0 gives ±Infinity,
 * which also clears it). The reverse (z > 3 below the floor) is routine. Tests cannot build a case
 * with the floor cleared and z <= 3.
 */
export const R1_FLOOR_MULTIPLIER = 3n;

/** R3's never-seen-address outflow floor: the R1 whole-token floor ×10. It uses the fixed floor, not the
 * circulating-based R1 threshold, so R3 works before any snapshot (and circulating figure) exists. */
const R3_FLOOR_MULTIPLIER = 10n;

const R5_MINT_THRESHOLD = 3;
/** 7-day lookback in blocks: 7 days × 855,000 blocks/day ≈ 5,985,000 (this chain's ~0.101s block
 * cadence, not Ethereum's 12s). Blocks because `events.block` is the only time axis D1 can query by. */
const R5_WINDOW_BLOCKS = 5_985_000n;

export interface RuleEventInput {
  token_id: number;
  block: number;
  block_hash: string;
  tx_hash: string;
  log_index: number;
  from_addr: string;
  to_addr: string;
  value: string;
  kind: string;
}

export interface RuleSnapshotInput {
  block: number;
  treasury_balance: string | null;
  total_supply: string;
}

/** Registry-derived per-token metadata, composed by the caller like ingest.ts's `TokenEntry`. */
export interface RuleTokenMeta {
  decimals: number;
  emission: string;
  treasuries: readonly string[];
  /** Disjoint redemption/burn-origin address set, used by R2 only. Optional, defaults to []. */
  redemptions?: readonly string[];
}

export interface AnomalyDraft {
  token_id: number;
  opened_at: string;
  window_from_block: number;
  window_to_block: number;
  rule: string;
  magnitude: string;
  state: string;
  explanation: string;
  /** Dedup anchor: the triggering event's natural key. Set only by R1/R2/R3; R4/R5 dedupe upstream and
   * have no single triggering event. */
  trigger_tx_hash?: string;
  trigger_log_index?: number;
}

function absBigint(n: bigint): bigint {
  return n < 0n ? -n : n;
}

function makeDraft(
  tokenId: number,
  nowIso: string,
  fromBlock: number,
  toBlock: number,
  rule: string,
  magnitude: bigint | number,
  state: string,
  explanation: string,
  triggerTxHash?: string,
  triggerLogIndex?: number
): AnomalyDraft {
  return {
    token_id: tokenId,
    opened_at: nowIso,
    window_from_block: fromBlock,
    window_to_block: toBlock,
    rule,
    magnitude: magnitude.toString(),
    state,
    explanation,
    trigger_tx_hash: triggerTxHash,
    trigger_log_index: triggerLogIndex,
  };
}

function draftToStatement(db: D1Database, d: AnomalyDraft): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO anomalies (token_id, opened_at, window_from_block, window_to_block, rule, magnitude, state, explanation, trigger_tx_hash, trigger_log_index)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      d.token_id,
      d.opened_at,
      d.window_from_block,
      d.window_to_block,
      d.rule,
      d.magnitude,
      d.state,
      d.explanation,
      d.trigger_tx_hash ?? null,
      d.trigger_log_index ?? null
    );
}

/** Dedupe by (tx_hash, log_index) — the events table's own UNIQUE key — so a caller re-passing
 * the same on-chain event twice in one `newEvents` array is processed exactly once. */
function dedupeEvents(events: readonly RuleEventInput[]): RuleEventInput[] {
  const seen = new Set<string>();
  const out: RuleEventInput[] = [];
  for (const ev of events) {
    const key = `${ev.tx_hash}:${ev.log_index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ev);
  }
  return out;
}

/**
 * The whole R1 decision, pure and exported so the worker (`runR1`) and the replay harness
 * (collector/scripts/replay-detectors.ts) share one implementation.
 *
 * `history` must already exclude the candidate; this function does not check. runR1 filters out every
 * natural key of its own call's events of that kind, and the harness passes only events strictly
 * before the candidate.
 *
 * `history` may grow by `push` between calls (the harness does this): `r1AggregateCache` detects the
 * new `.length` and extends over the appended suffix. Edits, shrinking or splicing are not supported.
 *
 * Below R1_HISTORY_MIN_N it always returns `flagged: false`. Flagging sparse candidates on the floor
 * alone produced 1,117 R1 signals over the shadow week on the real dump (the rate contract allows 50);
 * dropping that path gives 40, with no token averaging over 1/day. So the floor
 * (`R1_FLOOR_MULTIPLIER × historic max`) matters only once n>=R1_HISTORY_MIN_N, where clearing it implies
 * z > R1_Z_THRESHOLD (see R1_FLOOR_MULTIPLIER). The floor here is decimals-based only: the harness dump
 * has no circulating input, so runR1 adds the circulating-based floor upstream.
 */
export interface R1EvaluateResult {
  flagged: boolean;
  magnitude: string;
}

interface R1Aggregate {
  n: number;
  mean: number;
  sumSqDev: number;
  max: bigint;
}

/**
 * Memoizes the O(history.length) aggregate (mean/sumSqDev/max) by the `history` array's identity.
 * runR1 passes the same array for every candidate of one (token,kind) in a call, so reuse is O(1)
 * (this avoided Cloudflare 1102 CPU-limit errors). The replay harness `push`es onto one array per group,
 * so the cache also records the length it was computed at: on growth it extends over the new suffix
 * (`extendR1Aggregate`, one Welford step per appended element), which is exactly equal to a from-scratch
 * two-pass computation. A shrink (not produced by either caller) triggers a full recompute.
 *
 * `WeakMap` so entries are collected once the per-call arrays are unreferenced.
 */
const r1AggregateCache = new WeakMap<readonly bigint[], R1Aggregate>();

function computeR1Aggregate(history: readonly bigint[], scale: number): R1Aggregate {
  const n = history.length;
  const nums = new Array<number>(n);
  let max = 0n;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const raw = history[i];
    if (raw > max) max = raw;
    const num = Number(raw) / scale;
    nums[i] = num;
    sum += num;
  }
  const mean = n > 0 ? sum / n : 0;
  let sumSqDev = 0;
  for (let i = 0; i < n; i++) sumSqDev += (nums[i] - mean) ** 2; // sum of squares, never negative
  return { n, mean, sumSqDev, max };
}

/**
 * Extends an aggregate over `existing.n` elements by the elements appended to `history` since
 * (indices `existing.n` .. `history.length - 1`) with Welford's online mean/M2 update: O(1) per point.
 * Exactly equal to `computeR1Aggregate` over the whole array, and valid whether `existing` came from
 * a prior compute or extend, since it only needs {n, mean, sumSqDev} to summarize the first `n` elements.
 */
function extendR1Aggregate(existing: R1Aggregate, history: readonly bigint[], scale: number): R1Aggregate {
  let { n, mean, sumSqDev, max } = existing;
  for (let i = n; i < history.length; i++) {
    const raw = history[i];
    if (raw > max) max = raw;
    const num = Number(raw) / scale;
    n += 1;
    const delta = num - mean;
    mean += delta / n;
    const delta2 = num - mean; // deviation from the updated mean (Welford)
    sumSqDev += delta * delta2;
  }
  return { n, mean, sumSqDev, max };
}

/** Gets (or computes/extends) `history`'s aggregate; relies on r1AggregateCache's append-only contract. */
function getR1Aggregate(history: readonly bigint[], scale: number): R1Aggregate {
  const cached = r1AggregateCache.get(history);
  let agg: R1Aggregate;
  if (!cached) {
    agg = computeR1Aggregate(history, scale);
  } else if (history.length > cached.n) {
    agg = extendR1Aggregate(cached, history, scale);
  } else if (history.length < cached.n) {
    agg = computeR1Aggregate(history, scale); // shrunk — cached state no longer applies; recompute
  } else {
    agg = cached; // unchanged since last call — reuse as-is
  }
  r1AggregateCache.set(history, agg);
  return agg;
}

export function r1Evaluate(history: readonly bigint[], candidate: bigint, decimals: number): R1EvaluateResult {
  const scale = 10 ** decimals;
  const agg = getR1Aggregate(history, scale);
  const magnitude = candidate.toString();

  if (agg.n < R1_HISTORY_MIN_N) {
    return { flagged: false, magnitude }; // below the minimum population: never flag
  }

  const decimalsFloor = R1_FLOOR_TOKENS * 10n ** BigInt(decimals);
  const historicFloor = R1_FLOOR_MULTIPLIER * agg.max;
  const floor = decimalsFloor > historicFloor ? decimalsFloor : historicFloor;
  if (candidate < floor) return { flagged: false, magnitude };

  const std = Math.sqrt(agg.sumSqDev / agg.n);
  const candidateNum = Number(candidate) / scale;
  const z = (candidateNum - agg.mean) / std; // std===0, candidate!==mean -> +-Infinity -> flags correctly
  return { flagged: z > R1_Z_THRESHOLD, magnitude };
}

/**
 * R1 — issuance/redemption/mint/burn size. `history` comes from a fresh `events` query scoped to
 * (token, kind), not from `newEvents`, with every natural key of this call's own events of that kind
 * filtered out, so a candidate is never part of its own population (that dampened z by >2x). The
 * filtered array is built once per kind and shared by all candidates of the kind, which is what makes
 * r1AggregateCache reuse O(1). The n>=R1_HISTORY_MIN_N gate counts this filtered history.
 *
 * Floor: `max(0.5%·circulating, R1_FLOOR_TOKENS·10^decimals)` is applied here as a pre-filter, since
 * r1Evaluate has no snapshot input. r1Evaluate's `R1_FLOOR_MULTIPLIER × historic max` floor is layered
 * on top, so a candidate must clear both before the z-score check.
 *
 * CPU cost is O(history size + events this tick), not their product.
 */
async function runR1(
  db: D1Database,
  tokenId: number,
  events: readonly RuleEventInput[],
  latestSnapshot: RuleSnapshotInput | null,
  tokenMeta: RuleTokenMeta,
  nowIso: string,
  drafts: AnomalyDraft[]
): Promise<void> {
  const decimalsFloor = R1_FLOOR_TOKENS * 10n ** BigInt(tokenMeta.decimals);

  let circulating: bigint | null = null;
  if (latestSnapshot) {
    const totalSupply = BigInt(latestSnapshot.total_supply);
    const treasury = latestSnapshot.treasury_balance !== null ? BigInt(latestSnapshot.treasury_balance) : null;
    circulating = treasury !== null ? totalSupply - treasury : totalSupply;
  }
  const pctOfCirculating = circulating !== null && circulating > 0n ? circulating / 200n : 0n; // 0.5% = /200
  const absoluteFloor = pctOfCirculating > decimalsFloor ? pctOfCirculating : decimalsFloor;

  const historyCache = new Map<string, bigint[]>();

  for (const ev of events) {
    if (!R1_KINDS.has(ev.kind)) continue;
    const value = BigInt(ev.value);
    if (value < absoluteFloor) continue; // circulating-based floor applies before r1Evaluate

    let history = historyCache.get(ev.kind);
    if (history === undefined) {
      const ownKeys = new Set(events.filter((e) => e.kind === ev.kind).map((e) => `${e.tx_hash}:${e.log_index}`));
      const rows = (
        await db
          .prepare('SELECT value, tx_hash, log_index FROM events WHERE token_id = ? AND kind = ?')
          .bind(tokenId, ev.kind)
          .all<{ value: string; tx_hash: string; log_index: number }>()
      ).results ?? [];
      history = rows.filter((r) => !ownKeys.has(`${r.tx_hash}:${r.log_index}`)).map((r) => BigInt(r.value));
      historyCache.set(ev.kind, history);
    }

    const { flagged } = r1Evaluate(history, value, tokenMeta.decimals);
    if (flagged) {
      drafts.push(
        makeDraft(
          tokenId,
          nowIso,
          ev.block,
          ev.block,
          'R1',
          value,
          'detected',
          `${ev.kind} size anomaly: value=${value.toString()} n=${history.length}`,
          ev.tx_hash,
          ev.log_index
        )
      );
    }
  }
}

/**
 * R2 — mint/burn outside the known emission/redemption sets. A `mint` is OK only into the emission
 * set (`treasuries`); a mint into the redemption address stays flagged. Mints are checked on every
 * token mintOutsideEmission can check: 'treasury' ones and 'unknown' ones (against the platform set
 * alone). A `burn` is checked only on 'treasury' tokens and is OK from either set (routing tokens
 * through the known redeemer before burning is the expected redemption path). Anything bypassing both
 * sets is flagged `needs_review`, not auto-confirmed (legitimate treasury restructuring could explain it).
 *
 * Both sets are the union of the token's own `treasuries`/`redemptions` and the module-level
 * PLATFORM_TREASURY_SET/PLATFORM_REDEMPTION_SET, so a mint/burn touching a known platform address is
 * never flagged, whether or not this token has crossed the attribution threshold for it.
 */
function runR2(
  tokenId: number,
  events: readonly RuleEventInput[],
  tokenMeta: RuleTokenMeta,
  nowIso: string,
  drafts: AnomalyDraft[]
): void {
  const checkBurns = tokenMeta.emission === 'treasury';
  const treasurySet = new Set([...tokenMeta.treasuries.map((t) => t.toLowerCase()), ...PLATFORM_TREASURY_SET]);
  const redemptionSet = new Set([...(tokenMeta.redemptions ?? []).map((r) => r.toLowerCase()), ...PLATFORM_REDEMPTION_SET]);

  for (const ev of events) {
    if (ev.kind === 'mint' && mintOutsideEmission(ev.to_addr, tokenMeta) === true) {
      drafts.push(
        makeDraft(
          tokenId,
          nowIso,
          ev.block,
          ev.block,
          'R2',
          BigInt(ev.value),
          'needs_review',
          `mint outside known emission set: to=${ev.to_addr} value=${ev.value}`,
          ev.tx_hash,
          ev.log_index
        )
      );
    } else if (
      checkBurns &&
      ev.kind === 'burn' &&
      !treasurySet.has(ev.from_addr.toLowerCase()) &&
      !redemptionSet.has(ev.from_addr.toLowerCase())
    ) {
      drafts.push(
        makeDraft(
          tokenId,
          nowIso,
          ev.block,
          ev.block,
          'R2',
          BigInt(ev.value),
          'needs_review',
          `burn outside known emission/redemption set: from=${ev.from_addr} value=${ev.value}`,
          ev.tx_hash,
          ev.log_index
        )
      );
    }
  }
}

/**
 * R3 — treasury outflow (from a known treasury) above 10× the R1 whole-token floor, to an address this
 * token's `events` has never mentioned, as `from_addr` or `to_addr`, strictly before the candidate by
 * (block, log_index). `kind==='issue'` alone is not enough: a treasury<->treasury transfer also
 * classifies as `issue`, and the never-seen check filters those out (a sibling treasury appears in
 * prior events).
 *
 * Ordering, not just identity, must be excluded. A tick spans up to ~6000 blocks, so a same-tick
 * "drain then forward" (treasury -> fresh address at block N, fresh address -> elsewhere at N+1) is
 * normal, and both legs are already in `events`. Excluding only the candidate's own row would let the
 * later leg count as a prior sighting and suppress the flag on the first outflow. The query requires
 * `block < candidate.block OR (block = candidate.block AND log_index < candidate.log_index)`, which also
 * excludes the candidate itself.
 *
 * Per-tick cap: one uncapped D1 "prior sighting" query per qualifying event could hit the Cloudflare
 * 1102 CPU limit when a `dirty_deferred` backlog holds hundreds of outflows. Only the first
 * `R3_MAX_EVENTS_PER_TICK` qualifying events, oldest-first by (block, log_index), are queried. This
 * is a best-effort shadow-phase signal: a never-seen address whose qualifying event falls past the cap
 * goes unflagged until a later tick's range re-examines it, visible only as an absence.
 */
const R3_MAX_EVENTS_PER_TICK = 50;
async function runR3(
  db: D1Database,
  tokenId: number,
  events: readonly RuleEventInput[],
  tokenMeta: RuleTokenMeta,
  nowIso: string,
  drafts: AnomalyDraft[]
): Promise<void> {
  if (tokenMeta.treasuries.length === 0) return;
  const treasurySet = new Set(tokenMeta.treasuries.map((t) => t.toLowerCase()));
  const floor = R1_FLOOR_TOKENS * 10n ** BigInt(tokenMeta.decimals) * R3_FLOOR_MULTIPLIER;

  // Oldest-first, so the cap keeps the earliest qualifying events.
  const orderedEvents = [...events].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
  let queriedCount = 0;

  for (const ev of orderedEvents) {
    if (ev.kind !== 'issue') continue; // only treasury-outflow-shaped events are candidates
    if (!treasurySet.has(ev.from_addr.toLowerCase())) continue; // defensive: classify() should guarantee this
    const value = BigInt(ev.value);
    if (value < floor) continue;
    if (queriedCount >= R3_MAX_EVENTS_PER_TICK) break;
    queriedCount += 1;

    const to = ev.to_addr.toLowerCase();
    const priorSighting = await db
      .prepare(
        `SELECT 1 FROM events WHERE token_id = ? AND (from_addr = ? OR to_addr = ?)
           AND (block < ? OR (block = ? AND log_index < ?)) LIMIT 1`
      )
      .bind(tokenId, to, to, ev.block, ev.block, ev.log_index)
      .first();
    if (priorSighting) continue; // address appeared strictly earlier -> not "never-seen"

    drafts.push(
      makeDraft(
        tokenId,
        nowIso,
        ev.block,
        ev.block,
        'R3',
        value,
        'detected',
        `treasury outflow to never-seen address ${ev.to_addr}: value=${value.toString()} floor=${floor.toString()}`,
        ev.tx_hash,
        ev.log_index
      )
    );
  }
}

export interface SnapshotPairRow {
  block: number;
  ui_multiplier: string | null;
  is_baseline: number;
}

/**
 * R4's own read of the two most recent `balance_snapshots` rows by block, when the caller did not
 * pass them; the pair is invalid only when the more recent one is a baseline (era just restarted,
 * nothing in-era to compare it to), detect-r0.ts's `sameEraPair` rule.
 */
async function loadSameEraSnapshotPair(db: D1Database, tokenId: number): Promise<[SnapshotPairRow, SnapshotPairRow] | null> {
  const rows = (
    await db
      .prepare(`SELECT block, ui_multiplier, is_baseline FROM balance_snapshots WHERE token_id = ? ORDER BY block DESC, id DESC LIMIT 2`)
      .bind(tokenId)
      .all<SnapshotPairRow>()
  ).results ?? [];

  return sameEraPair(rows);
}

/**
 * R4 — multiplier decrease between consecutive same-era snapshots. It uses the latest rows the caller
 * passed (the batched detector loop) or queries D1 for the pair itself, since `latestSnapshot` lacks
 * the previous one. A decrease is `needs_review`, never auto-confirmed
 * (a negative rebase can legitimately lower a multiplier); an increase, or either side NULL (a genuine
 * "no multiplier" revert), is not an anomaly.
 *
 * Dedup: the same (b1, b2) pair stays the latest pair on every tick until a new snapshot lands, so an
 * existing `anomalies(rule='R4')` row for the exact `(token_id, window_from_block, window_to_block)`
 * window is checked before inserting.
 */
async function runR4(
  db: D1Database,
  tokenId: number,
  nowIso: string,
  drafts: AnomalyDraft[],
  latestRows?: readonly SnapshotPairRow[]
): Promise<void> {
  const pair = latestRows ? sameEraPair(latestRows) : await loadSameEraSnapshotPair(db, tokenId);
  if (!pair) return;
  const [b1, b2] = pair;
  if (b1.ui_multiplier === null || b2.ui_multiplier === null) return;

  const m1 = BigInt(b1.ui_multiplier);
  const m2 = BigInt(b2.ui_multiplier);
  if (m2 >= m1) return;

  const alreadyFlagged = await db
    .prepare(`SELECT 1 FROM anomalies WHERE token_id = ? AND rule = 'R4' AND window_from_block = ? AND window_to_block = ? LIMIT 1`)
    .bind(tokenId, b1.block, b2.block)
    .first();
  if (alreadyFlagged) return; // this snapshot pair was already flagged

  drafts.push(
    makeDraft(
      tokenId,
      nowIso,
      b1.block,
      b2.block,
      'R4',
      absBigint(m1 - m2),
      'needs_review',
      `multiplier decreased ${b1.ui_multiplier}→${b2.ui_multiplier} between blocks ${b1.block} and ${b2.block}`
    )
  );
}

/**
 * R5 — treasury-candidate detection: an address receiving ≥3 `mint` events within a rolling 7-day
 * (block-denominated) window, on a token with `emission==='unknown'` (the rule exists because that
 * token's treasury is unmapped; `treasury`-emission tokens have nothing to discover). This is a registry
 * data gap, not a public anomaly, so the explanation text says so. The platform's emission addresses are
 * never candidates: they are in every token's emission set already.
 *
 * One aggregate query per token: `GROUP BY to_addr HAVING COUNT(*) >= threshold`, scoped to the distinct
 * `to_addr`s of this call's new mint events (an address with no new mint has nothing new to evaluate).
 * A per-event query with a cap would silently lose candidates past the cap, because index.ts's
 * dirty-queue bookkeeping advances the watermark regardless of what R5 skipped. This has no cap.
 *
 * Window anchor (approximation): one shared window ends at the highest block among this call's mint
 * events, not one per candidate. A tick spans at most ~6,000 blocks, ~0.1% of the ~5,985,000-block
 * window, so the shift is negligible for a best-effort shadow-phase signal.
 *
 * Dedup, two layers (the signal fires once; a registry update resolves it out-of-band):
 *   1. Within a run: grouping by `to_addr` yields one draft per address.
 *   2. Across runs: one batched query checks for an existing `anomalies(rule='R5')` row on this token
 *      whose `explanation` equals the deterministic text for that address, and skips it.
 * The explanation uses the lowercased address so the match in point 2 is case-independent.
 */
async function runR5(
  db: D1Database,
  tokenId: number,
  events: readonly RuleEventInput[],
  tokenMeta: RuleTokenMeta,
  nowIso: string,
  drafts: AnomalyDraft[]
): Promise<void> {
  if (tokenMeta.emission !== 'unknown') return;

  const mintEvents = events.filter((ev) => ev.kind === 'mint');
  if (mintEvents.length === 0) return;

  // A platform emission address is already in every token's emission set (classify() and R2 use it), so it
  // is no candidate: raising it only asked a person to close the same review for each new token.
  const mintToAddrs = [...new Set(mintEvents.map((ev) => ev.to_addr.toLowerCase()))].filter((a) => !PLATFORM_TREASURY_SET.has(a));
  if (mintToAddrs.length === 0) return;
  const maxBlock = Math.max(...mintEvents.map((ev) => ev.block));
  const windowFrom = maxBlock - Number(R5_WINDOW_BLOCKS);

  // D1 caps bound parameters per statement: each chunk also binds token_id, two blocks and the threshold.
  const countRows: { to_addr: string; n: number }[] = [];
  for (const chunk of chunkArray(mintToAddrs, D1_IN_CLAUSE_BATCH - 4)) {
    const placeholders = chunk.map(() => '?').join(',');
    const rows =
      (
        await db
          .prepare(
            `SELECT to_addr, COUNT(*) as n FROM events
               WHERE token_id = ? AND kind = 'mint' AND to_addr IN (${placeholders}) AND block > ? AND block <= ?
               GROUP BY to_addr HAVING COUNT(*) >= ?`
          )
          .bind(tokenId, ...chunk, windowFrom, maxBlock, R5_MINT_THRESHOLD)
          .all<{ to_addr: string; n: number }>()
      ).results ?? [];
    countRows.push(...rows);
  }
  const explanationByAddr = new Map(
    countRows.map((r) => [r.to_addr, `treasury candidate ${r.to_addr} — registry issue, not public anomaly`])
  );
  const explanations = [...explanationByAddr.values()];
  const alreadyFlaggedRows: { explanation: string }[] = [];
  for (const chunk of chunkArray(explanations, D1_IN_CLAUSE_BATCH - 1)) {
    const placeholders = chunk.map(() => '?').join(',');
    const rows =
      (
        await db
          .prepare(`SELECT explanation FROM anomalies WHERE token_id = ? AND rule = 'R5' AND explanation IN (${placeholders})`)
          .bind(tokenId, ...chunk)
          .all<{ explanation: string }>()
      ).results ?? [];
    alreadyFlaggedRows.push(...rows);
  }
  const alreadyFlaggedExplanations = new Set(alreadyFlaggedRows.map((r) => r.explanation));

  for (const row of countRows) {
    const explanation = explanationByAddr.get(row.to_addr)!;
    if (alreadyFlaggedExplanations.has(explanation)) continue; // already surfaced by a prior tick

    drafts.push(makeDraft(tokenId, nowIso, Math.max(windowFrom + 1, 0), maxBlock, 'R5', row.n, 'needs_review', explanation));
  }
}

export async function runRules(
  db: D1Database,
  tokenId: number,
  newEvents: readonly RuleEventInput[],
  latestSnapshot: RuleSnapshotInput | null,
  tokenMeta: RuleTokenMeta,
  nowIso: string,
  /** The token's latest two snapshot rows, most recent first, when the caller already read them
   * (index.ts's batched detector loop); R4 then pairs them instead of reading them again. */
  latestRows?: readonly SnapshotPairRow[]
): Promise<AnomalyDraft[]> {
  const events = dedupeEvents(newEvents).filter((ev) => ev.token_id === tokenId);

  const drafts: AnomalyDraft[] = [];

  await runR1(db, tokenId, events, latestSnapshot, tokenMeta, nowIso, drafts);
  runR2(tokenId, events, tokenMeta, nowIso, drafts);
  await runR3(db, tokenId, events, tokenMeta, nowIso, drafts);
  await runR4(db, tokenId, nowIso, drafts, latestRows);
  await runR5(db, tokenId, events, tokenMeta, nowIso, drafts);

  // R1/R2/R3 drafts carry trigger_tx_hash/trigger_log_index. Reprocessing the same dirty range after a
  // crash re-derives identical drafts, so each is skipped if an identical (token_id, rule,
  // trigger_tx_hash, trigger_log_index) row exists. R4/R5 dedupe upstream and insert unconditionally.
  const toInsert: AnomalyDraft[] = [];
  for (const d of drafts) {
    if (d.trigger_tx_hash === undefined || d.trigger_log_index === undefined) {
      toInsert.push(d);
      continue;
    }
    // One existence probe per draft with trigger fields; drafts are rare after calibration.
    const dup = await db
      .prepare(
        `SELECT 1 FROM anomalies WHERE token_id = ? AND rule = ? AND trigger_tx_hash = ? AND trigger_log_index = ? LIMIT 1`
      )
      .bind(d.token_id, d.rule, d.trigger_tx_hash, d.trigger_log_index)
      .first();
    if (dup) continue;
    toInsert.push(d);
  }

  if (toInsert.length > 0) {
    await db.batch(toInsert.map((d) => draftToStatement(db, d)));
  }

  return toInsert;
}
