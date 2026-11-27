#!/usr/bin/env -S npx tsx
// Replays a dump of `events` rows through the R1 calibration math OFFLINE (no D1, no worker):
// reads a JSON array of {token_id, kind, value, block, tx_hash, log_index[, decimals]}, filters to
// the same 4 kinds R1 evaluates (R1_KINDS — a production dump also carries 'transfer' rows R1
// never looks at), groups by (token_id, kind), sorts each group by (block, log_index), and walks
// each group incrementally: `history` is every event of that group ALREADY SEEN (strictly before
// the one being evaluated) — never the candidate itself — exactly the contract r1Evaluate's own
// doc comment (collector/src/detect-rules.ts) requires, and exactly the order the worker would
// have seen them in (ingest.ts persists strictly in (block, log_index) order per chunk). The
// candidate is evaluated first, THEN `.push()`ed onto the SAME `history` array for whatever comes
// after it in the same group — so it can never contaminate its own evaluation, and the group's
// history only ever grows, never shrinks or gets replaced with a different array object. This
// append-only-in-place mutation is exactly the pattern r1Evaluate's own r1AggregateCache is built
// to handle (an earlier version of this cache keyed on array
// identity alone and silently served a stale, empty aggregate on every call after the first here —
// see that cache's own doc comment in detect-rules.ts) — each step below is an O(1) incremental
// extension, not a fresh O(history size) recompute, so the whole group replays in O(group size),
// not O(group size²).
//
// ONE implementation, never a re-derivation: r1Evaluate + R1_HISTORY_MIN_N + R1_KINDS are imported
// directly from ../src/detect-rules.js, the exact same module and constants the Worker's runR1
// uses — this script must NEVER carry its own copy of the floor/z-score math (see this repo's own
// commit history for what happens when a second, independently-maintained copy of detector math
// drifts from the original).
//
// KNOWN, ACCEPTED GAP vs. the real Worker: this dump carries no `balance_snapshots`, so this
// replay cannot reproduce the Worker's circulating-supply-based floor component (0.5% of
// circulating, see runR1's own doc comment) — only r1Evaluate's own floor (decimals + 3x historic
// max) and z-score, which is everything r1Evaluate itself is responsible for. Since the circulating
// floor only ever RAISES the bar the real Worker applies on top of r1Evaluate's, this replay's flag
// count is an UPPER BOUND on what the Worker would actually have produced — a safe, conservative
// approximation for gating the rate contract: if THIS script's count already clears the
// contract, the real Worker's (equal-or-lower) count does too.
//
// `decimals`: taken from the dump row's own `decimals` column when present, else 18 (this
// registry's default — see detect-rules.ts's RuleTokenMeta doc comment).
//
// Prints per-rule totals (today: R1 only — the only detector this task calibrates) and per-token
// daily rates, then exits 1 if the R1 rate contract fails: total > MAX_TOTAL (default 50) or any
// token averaging MORE THAN 1 flag/day across the dump's own block span (span in days = (maxBlock
// - minBlock) / 855_000 — this chain's measured cadence, the same figure detect-rules.ts's
// R5_WINDOW_BLOCKS doc comment derives 7 days from). The per-token rate's span is floored at 1 day
// (see replay()'s own comment) so a short/synthetic dump (this script's own fixture test included)
// can't make the rate check spuriously explode from dividing by a near-zero span — real production
// dumps (a shadow WEEK) are always comfortably above that floor, so it never binds there.
//
// Usage: npx tsx collector/scripts/replay-detectors.ts --dump events.json [--max-total 50]
import { readFileSync } from 'node:fs';
import { r1Evaluate, R1_HISTORY_MIN_N, R1_KINDS } from '../src/detect-rules.js';

// R1_HISTORY_MIN_N is imported (not just r1Evaluate) even though this script never references it
// directly — it is part of the "one shared implementation" contract: importing it here, even
// unused, is a compile-time tripwire that this script's import line stays wired to the same module
// r1Evaluate itself lives in.
void R1_HISTORY_MIN_N;

const BLOCKS_PER_DAY = 855_000;
const DEFAULT_MAX_TOTAL = 50;
const DEFAULT_DECIMALS = 18;

interface DumpRow {
  token_id: number;
  kind: string;
  value: string;
  block: number;
  tx_hash: string;
  log_index: number;
  decimals?: number;
}

interface ParsedArgs {
  dumpPath: string;
  maxTotal: number;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let dumpPath: string | undefined;
  let maxTotal = DEFAULT_MAX_TOTAL;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dump') {
      dumpPath = argv[++i];
      if (dumpPath === undefined) throw new Error('--dump requires a path argument');
    } else if (arg === '--max-total') {
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`--max-total must be a non-negative number, got: ${String(raw)}`);
      }
      maxTotal = n;
    } else {
      throw new Error(`unrecognized argument: ${arg}`);
    }
  }

  if (!dumpPath) {
    throw new Error('usage: replay-detectors.ts --dump <events.json> [--max-total 50]');
  }
  return { dumpPath, maxTotal };
}

function requireField(row: Record<string, unknown>, field: string, rowIndex: number): unknown {
  if (!(field in row)) throw new Error(`dump row ${rowIndex} is missing required field "${field}"`);
  return row[field];
}

/** Reads and structurally validates the dump — fails loudly (not silently) on a malformed row
 * rather than producing a quietly-wrong rate-contract verdict. */
function loadDump(path: string): DumpRow[] {
  const raw = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`dump at ${path} is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`dump at ${path} must be a JSON array of event rows`);

  const rows: DumpRow[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const r = parsed[i];
    if (typeof r !== 'object' || r === null) throw new Error(`dump row ${i} is not an object`);
    const row = r as Record<string, unknown>;

    const tokenId = requireField(row, 'token_id', i);
    const kind = requireField(row, 'kind', i);
    const value = requireField(row, 'value', i);
    const block = requireField(row, 'block', i);
    const txHash = requireField(row, 'tx_hash', i);
    const logIndex = requireField(row, 'log_index', i);

    if (typeof tokenId !== 'number') throw new Error(`dump row ${i}: token_id must be a number`);
    if (typeof kind !== 'string') throw new Error(`dump row ${i}: kind must be a string`);
    if (typeof value !== 'string') throw new Error(`dump row ${i}: value must be a string (raw base units)`);
    if (typeof block !== 'number') throw new Error(`dump row ${i}: block must be a number`);
    if (typeof txHash !== 'string') throw new Error(`dump row ${i}: tx_hash must be a string`);
    if (typeof logIndex !== 'number') throw new Error(`dump row ${i}: log_index must be a number`);

    let decimals: number | undefined;
    if ('decimals' in row) {
      const d = row.decimals;
      if (typeof d !== 'number') throw new Error(`dump row ${i}: decimals must be a number when present`);
      decimals = d;
    }

    // BigInt(value) is validated eagerly here (not deferred to replay()) so a malformed `value`
    // fails with a row-indexed error message rather than an opaque BigInt parse error mid-replay.
    try {
      BigInt(value);
    } catch {
      throw new Error(`dump row ${i}: value "${value}" is not a valid integer string`);
    }

    rows.push({ token_id: tokenId, kind, value, block, tx_hash: txHash, log_index: logIndex, decimals });
  }
  return rows;
}

interface TokenRate {
  tokenId: number;
  count: number;
  rate: number;
}

interface ReplayResult {
  total: number;
  perToken: Map<number, number>;
  spanDays: number;
}

/**
 * Walks every R1-eligible (token,kind) group in (block, log_index) order, evaluating each row
 * against its own group's PRIOR history (see this file's own header for the exact contract) via
 * the SAME r1Evaluate the Worker calls.
 */
function replay(rows: readonly DumpRow[]): ReplayResult {
  let minBlock = Infinity;
  let maxBlock = -Infinity;
  for (const r of rows) {
    if (r.block < minBlock) minBlock = r.block;
    if (r.block > maxBlock) maxBlock = r.block;
  }
  const spanDays = rows.length > 0 ? Math.max(maxBlock - minBlock, 0) / BLOCKS_PER_DAY : 0;

  const groups = new Map<string, DumpRow[]>();
  for (const r of rows) {
    if (!R1_KINDS.has(r.kind)) continue; // R1 never evaluates this kind (e.g. 'transfer') — neither does this replay
    const key = `${r.token_id}:${r.kind}`;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(r);
  }

  let total = 0;
  const perToken = new Map<number, number>();

  for (const group of groups.values()) {
    group.sort((a, b) => a.block - b.block || a.log_index - b.log_index);
    const history: bigint[] = [];
    for (const row of group) {
      const decimals = row.decimals ?? DEFAULT_DECIMALS;
      const candidate = BigInt(row.value);

      const { flagged } = r1Evaluate(history, candidate, decimals);
      if (flagged) {
        total += 1;
        perToken.set(row.token_id, (perToken.get(row.token_id) ?? 0) + 1);
      }

      history.push(candidate); // evaluated first, appended after — never contaminates its own check
    }
  }

  return { total, perToken, spanDays };
}

/** Span floor (see this script's own header for why): a dump spanning well under a day (this
 * script's own fixture test included) would otherwise divide any nonzero count by a near-zero
 * span and spuriously blow the per-token rate past 1/day — real shadow-week dumps are always
 * comfortably above 1 day, so this floor never binds there. */
function tokenRates(result: ReplayResult): TokenRate[] {
  const denominator = Math.max(result.spanDays, 1);
  return [...result.perToken.entries()]
    .map(([tokenId, count]) => ({ tokenId, count, rate: count / denominator }))
    .sort((a, b) => b.count - a.count || a.tokenId - b.tokenId);
}

function formatReport(result: ReplayResult, maxTotal: number): { text: string; ok: boolean } {
  const lines: string[] = [];
  const rates = tokenRates(result);

  lines.push(`R1 total: ${result.total} (contract: <= ${maxTotal})`);
  lines.push(`dump span: ${result.spanDays.toFixed(4)} days`);
  lines.push(`top ${Math.min(10, rates.length)} token(s) by R1 signal count:`);
  for (const { tokenId, count, rate } of rates.slice(0, 10)) {
    lines.push(`  token ${tokenId}: ${count} signal(s) (${rate.toFixed(3)}/day)`);
  }

  const totalOk = result.total <= maxTotal;
  const rateViolations = rates.filter((r) => r.rate > 1);
  const rateOk = rateViolations.length === 0;

  if (!totalOk) {
    lines.push(`FAIL: R1 total ${result.total} exceeds --max-total ${maxTotal}`);
  }
  if (!rateOk) {
    lines.push(`FAIL: ${rateViolations.length} token(s) exceed 1 R1 signal/day average:`);
    for (const v of rateViolations) lines.push(`  token ${v.tokenId}: ${v.rate.toFixed(3)}/day (${v.count} signals)`);
  }
  if (totalOk && rateOk) {
    lines.push('PASS: R1 rate contract satisfied');
  }

  return { text: lines.join('\n'), ok: totalOk && rateOk };
}

function main(): void {
  const { dumpPath, maxTotal } = parseArgs(process.argv.slice(2));
  const rows = loadDump(dumpPath);
  const result = replay(rows);
  const { text, ok } = formatReport(result, maxTotal);
  console.log(text);
  if (!ok) process.exit(1);
}

main();
