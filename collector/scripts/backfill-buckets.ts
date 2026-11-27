#!/usr/bin/env -S npx tsx
// ONE-TIME backfill: derives the FULL events_buckets table from a dump of
// `events` and emits idempotent UPSERT SQL (the exact same absolute-recompute statement shape
// materializeTick writes — collector/src/materialize.ts) chunked into files an operator applies
// with `wrangler d1 execute --remote --file=...`. Reuses groupEventsIntoBuckets — ONE
// implementation of the bucket math, never a re-derivation (same discipline as
// replay-detectors.ts's own import-not-copy of r1Evaluate).
//
// `--dump` is the SAME dump format collector/scripts/replay-detectors.ts consumes (token_id, kind,
// value, block[, tx_hash, log_index, decimals]) — this script only reads token_id/kind/value/block
// (the fields groupEventsIntoBuckets needs); any other field present is ignored, not rejected, so
// the SAME dump produced for the R1 rate-contract replay can feed this script directly too (see
// collector/migrations/2026-09-remote-applied.sql's entry 10 operational order, which reuses the same
// dump for the R1 rate-contract replay).
//
// `--as-of` sets every emitted row's `updated_at` (default: `new Date().toISOString()` at the
// moment this script runs). This IS an offline script, never worker code — the rest of this
// project's convention (index.ts/snapshots.ts/etc. always take `nowIso` from the caller, never
// call `new Date()` internally) doesn't apply here; there is no caller to take it from.
//
// NO D1, NO RPC: pure dump-in, SQL-files-out transformation — same philosophy as
// backfill-token-history.ts's own chunkStatements (this script's own chunkStatements below
// mirrors that shape independently, by choice — a separate script with its own contract, not a
// shared dependency).
//
// Usage:
//   npx tsx collector/scripts/backfill-buckets.ts --dump events.json --out-dir ./backfill-sql \
//     [--cursor <ingest cursor last_block at dump time>] [--per-file 2000] [--as-of 2026-09-15T00:00:00.000Z]
//
// Every statement is an absolute UPSERT of the dump's totals, so applying one after the live
// queue-driven pass has recomputed the same bucket from newer events would overwrite the newer
// value with a stale one. Only buckets fully below `--cursor` minus one bucket are emitted (the
// live pass only rewrites buckets that received events since the dump); the rest are listed on
// stdout and left to the live pass. `--cursor` defaults to the highest block in the dump, which
// can only leave out more, never less.
//
// APPLYING THE OUTPUT (operator's job, NOT run by this script): for each generated file, in order:
//   wrangler d1 execute <db> --remote --file=<out-dir>/buckets-NNNN.sql

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { groupEventsIntoBuckets, BUCKET_BLOCKS, type BucketAgg } from '../src/materialize.js';

const DEFAULT_PER_FILE = 2000;

interface DumpRow {
  token_id: number;
  kind: string;
  value: string;
  block: number;
}

interface ParsedArgs {
  dumpPath: string;
  outDir: string;
  perFile: number;
  asOf: string;
  cursor: number | undefined;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let dumpPath: string | undefined;
  let outDir: string | undefined;
  let perFile = DEFAULT_PER_FILE;
  let asOf: string | undefined;
  let cursor: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dump') {
      dumpPath = argv[++i];
      if (dumpPath === undefined) throw new Error('--dump requires a path argument');
    } else if (arg === '--out-dir') {
      outDir = argv[++i];
      if (outDir === undefined) throw new Error('--out-dir requires a path argument');
    } else if (arg === '--per-file') {
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`--per-file must be a positive integer, got: ${String(raw)}`);
      perFile = n;
    } else if (arg === '--cursor') {
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) throw new Error(`--cursor must be a non-negative integer block, got: ${String(raw)}`);
      cursor = n;
    } else if (arg === '--as-of') {
      asOf = argv[++i];
      if (asOf === undefined) throw new Error('--as-of requires an ISO timestamp argument');
    } else {
      throw new Error(`unrecognized argument: ${arg}`);
    }
  }

  if (!dumpPath || !outDir) {
    throw new Error('usage: backfill-buckets.ts --dump <events.json> --out-dir <dir> [--cursor <block>] [--per-file 2000] [--as-of <ISO>]');
  }
  return { dumpPath, outDir, perFile, asOf: asOf ?? new Date().toISOString(), cursor };
}

function requireField(row: Record<string, unknown>, field: string, rowIndex: number): unknown {
  if (!(field in row)) throw new Error(`dump row ${rowIndex} is missing required field "${field}"`);
  return row[field];
}

/** Reads and structurally validates the dump — fails loudly on a malformed row rather than
 * silently emitting wrong SQL. Only reads token_id/kind/value/block (see this file's own header);
 * any other field present (tx_hash, log_index, decimals — replay-detectors.ts's own dump shape)
 * is ignored, not rejected, so the same dump file works for both scripts. */
function loadDump(dumpPath: string): DumpRow[] {
  const raw = readFileSync(dumpPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`dump at ${dumpPath} is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`dump at ${dumpPath} must be a JSON array of event rows`);

  const rows: DumpRow[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const r = parsed[i];
    if (typeof r !== 'object' || r === null) throw new Error(`dump row ${i} is not an object`);
    const row = r as Record<string, unknown>;

    const tokenId = requireField(row, 'token_id', i);
    const kind = requireField(row, 'kind', i);
    const value = requireField(row, 'value', i);
    const block = requireField(row, 'block', i);

    if (typeof tokenId !== 'number') throw new Error(`dump row ${i}: token_id must be a number`);
    if (typeof kind !== 'string') throw new Error(`dump row ${i}: kind must be a string`);
    if (typeof value !== 'string') throw new Error(`dump row ${i}: value must be a string (raw base units)`);
    if (typeof block !== 'number') throw new Error(`dump row ${i}: block must be a number`);

    // Validated eagerly (same discipline as replay-detectors.ts's loadDump) so a malformed
    // `value` fails with a row-indexed error rather than an opaque BigInt parse error later.
    try {
      BigInt(value);
    } catch {
      throw new Error(`dump row ${i}: value "${value}" is not a valid integer string`);
    }

    rows.push({ token_id: tokenId, kind, value, block });
  }
  return rows;
}

/** The SAME UPSERT shape materializeTick writes (collector/src/materialize.ts) — one statement
 * per (token_id, bucket) pair, bigint amounts already converted to TEXT. Pure, exported for direct
 * testing. */
export function buildUpsertStatement(agg: BucketAgg, asOf: string): string {
  const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const values = [
    agg.token_id,
    agg.bucket,
    agg.mint_count,
    sqlString(agg.mint_amount.toString()),
    agg.burn_count,
    sqlString(agg.burn_amount.toString()),
    agg.issue_count,
    sqlString(agg.issue_amount.toString()),
    agg.redeem_count,
    sqlString(agg.redeem_amount.toString()),
    sqlString(asOf),
  ].join(', ');
  return (
    `INSERT INTO events_buckets (token_id, bucket, mint_count, mint_amount, burn_count, burn_amount, ` +
    `issue_count, issue_amount, redeem_count, redeem_amount, updated_at) VALUES (${values}) ` +
    `ON CONFLICT(token_id, bucket) DO UPDATE SET mint_count=excluded.mint_count, ` +
    `mint_amount=excluded.mint_amount, burn_count=excluded.burn_count, burn_amount=excluded.burn_amount, ` +
    `issue_count=excluded.issue_count, issue_amount=excluded.issue_amount, ` +
    `redeem_count=excluded.redeem_count, redeem_amount=excluded.redeem_amount, updated_at=excluded.updated_at;`
  );
}

/** Splits the aggregates into those safe to write (bucket entirely below the cursor's bucket minus
 * one, so no live pass can have recomputed it from newer events) and those left to the live pass.
 * Pure, exported for testing. */
export function splitByCursor(aggs: readonly BucketAgg[], cursor: number): { safe: BucketAgg[]; left: BucketAgg[] } {
  const safe: BucketAgg[] = [];
  const left: BucketAgg[] = [];
  for (const a of aggs) ((a.bucket + 1) * BUCKET_BLOCKS <= cursor - BUCKET_BLOCKS ? safe : left).push(a);
  return { safe, left };
}

/** Splits `statements` into chunks of at most `perFile`, preserving order — pure, exported for
 * testing (same shape as backfill-token-history.ts's own chunkStatements). */
export function chunkStatements(statements: readonly string[], perFile: number): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < statements.length; i += perFile) out.push(statements.slice(i, i + perFile));
  return out;
}

function main(): void {
  const { dumpPath, outDir, perFile, asOf, cursor: cursorArg } = parseArgs(process.argv.slice(2));
  const rows = loadDump(dumpPath);

  const grouped = groupEventsIntoBuckets(rows);
  const all = [...grouped.values()].sort((a, b) => a.token_id - b.token_id || a.bucket - b.bucket);
  const cursor = cursorArg ?? rows.reduce((m, r) => Math.max(m, r.block), 0);
  const { safe: aggs, left } = splitByCursor(all, cursor);
  const statements = aggs.map((agg) => buildUpsertStatement(agg, asOf));

  mkdirSync(outDir, { recursive: true });
  const parts = chunkStatements(statements, perFile);
  for (let i = 0; i < parts.length; i++) {
    const fileName = `buckets-${String(i + 1).padStart(4, '0')}.sql`;
    const filePath = path.join(outDir, fileName);
    const header =
      `-- One-time events_buckets backfill, part ${i + 1}/${parts.length}\n` +
      `-- Apply with: wrangler d1 execute <db> --remote --file=${filePath}\n` +
      `-- Idempotent (absolute-recompute UPSERT, the exact shape materializeTick writes) — safe to re-apply. Only buckets fully below the dump's cursor minus one bucket are included, so applying late cannot overwrite a newer live aggregate.\n\n`;
    writeFileSync(filePath, header + parts[i].join('\n') + '\n', 'utf8');
  }

  process.stdout.write(
    `[backfill-buckets] ${rows.length} event row(s) -> ${aggs.length} bucket(s) (BUCKET_BLOCKS=${BUCKET_BLOCKS}) -> ` +
      `${parts.length} file(s) (<=${perFile} statement(s)/file) written to ${outDir}\n`
  );
  if (left.length > 0) {
    const bucketsLeft = [...new Set(left.map((a) => a.bucket))].sort((a, b) => a - b);
    process.stdout.write(
      `[backfill-buckets] cursor ${cursor}: left ${left.length} bucket(s) out (newer than cursor minus one bucket; the live pass owns them): ` +
        `bucket ${bucketsLeft.join(', ')}\n`
    );
  }
}

main();
