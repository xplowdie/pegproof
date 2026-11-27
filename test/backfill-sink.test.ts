import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeStatementSink } from '../collector/scripts/backfill-token-history.js';

/**
 * makeStatementSink is the OTHER half of the
 * OOM defect backfill-token-history.ts's own "REPAIR" doc comment describes (the first half,
 * buildPolicyQueries, already has coverage in collector/test/backfill-token-history.test.ts) and
 * had ZERO committed test until this file: the earlier verification was an uncommitted scratch
 * script, never regression protection.
 *
 * ROOT SUITE, NOT collector/test/, DELIBERATELY: probed directly before writing this file — a
 * write from inside @cloudflare/vitest-pool-workers's nodejs_compat `node:fs` shim round-trips
 * within that same pool-workers test run, but the resulting file is NEVER actually visible to a
 * process outside it (confirmed: wrote to a fixed path from inside a pool-workers test, then
 * `ls`/`cat` from a separate shell immediately after found nothing) — i.e. it's a
 * sandboxed/virtual filesystem, not the real host disk. This suite's whole point is asserting real
 * durability/ordering/rotation on disk, which that sandbox cannot support. backfill-token-history.ts
 * is a plain-node CLI tool run via `tsx` anyway (never intended to run under Workers, and it was
 * since converted from `.mjs` to `.ts` for an unrelated reason — importing
 * registry.gen.ts's platform address constants directly), so the plain-node root suite is the
 * natural home for it, matching the existing precedent of test/backfill-buckets.test.ts and
 * test/onboard-discovery.test.ts for other collector/scripts/* files whose own real-world
 * execution environment is plain Node, not Workers.
 */
const ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';

describe('makeStatementSink (collector/scripts/backfill-token-history.ts)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'backfill-sink-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function filesSorted(): string[] {
    return readdirSync(dir).sort();
  }

  /** Strips the sink's own header (three `--` comment lines, then one blank line) and returns the
   * statement lines in order — the header format itself is covered by the existing
   * collector/test/backfill-token-history.test.ts suite; this helper only isolates the BODY so
   * these tests can assert on statement order/content without re-asserting header text. */
  function fileBody(name: string): string[] {
    const raw = readFileSync(path.join(dir, name), 'utf8');
    const bodyStart = raw.indexOf('\n\n') + 2;
    const body = raw.slice(bodyStart).trim();
    return body.length === 0 ? [] : body.split('\n');
  }

  it('statements from MULTIPLE append() calls land on disk, in order, in one file (below the cap)', () => {
    const sink = makeStatementSink(dir, 'TICK', ADDR, 100, false);
    sink.append(['S1', 'S2', 'S3']);
    sink.append(['S4', 'S5']);
    const files = filesSorted();
    expect(files).toHaveLength(1);
    expect(fileBody(files[0])).toEqual(['S1', 'S2', 'S3', 'S4', 'S5']);
  });

  it('each append() call is durable IMMEDIATELY — reading mid-stream, before any further append(), already sees exactly what was appended so far', () => {
    const sink = makeStatementSink(dir, 'TICK', ADDR, 100, false);
    sink.append(['S1', 'S2']);
    expect(fileBody(filesSorted()[0])).toEqual(['S1', 'S2']); // read BEFORE the next append() — proves no hidden in-process buffering
    sink.append(['S3']);
    expect(fileBody(filesSorted()[0])).toEqual(['S1', 'S2', 'S3']);
  });

  it('rotates at EXACTLY statementsPerFile across multiple append() calls: file N holds exactly the cap, file N+1 starts the next statement', () => {
    const sink = makeStatementSink(dir, 'TICK', ADDR, 3, false);
    sink.append(['S1', 'S2']); // still within file 1
    sink.append(['S3', 'S4']); // S3 completes file 1 (cap 3); S4 starts file 2
    const files = filesSorted();
    expect(files).toHaveLength(2);
    expect(fileBody(files[0])).toEqual(['S1', 'S2', 'S3']);
    expect(fileBody(files[1])).toEqual(['S4']);
  });

  it('a rotation boundary crossed MID-CHUNK: one append() call whose statements straddle the cap rotates correctly within that single call', () => {
    const sink = makeStatementSink(dir, 'TICK', ADDR, 5, false);
    // one "chunk" (one append() call) of 7 statements, cap 5 -> file1 gets 5, file2 gets 2, both within this ONE call
    sink.append(['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']);
    const files = filesSorted();
    expect(files).toHaveLength(2);
    expect(fileBody(files[0])).toEqual(['A1', 'A2', 'A3', 'A4', 'A5']);
    expect(fileBody(files[1])).toEqual(['A6', 'A7']);
  });

  it('the final, partial last file is already fully written the moment the last append() call returns — no separate flush/close step exists or is needed', () => {
    const sink = makeStatementSink(dir, 'TICK', ADDR, 10, false);
    sink.append(['S1', 'S2', 'S3']); // partial file: only 3 of 10
    const files = filesSorted();
    expect(files).toHaveLength(1);
    expect(fileBody(files[0])).toEqual(['S1', 'S2', 'S3']);
    expect(sink.summary()).toEqual({ filesWritten: 1, statementsWritten: 3 });
  });

  it('never accumulates in memory across chunks: a few thousand statements fed through many small append() calls land correctly on disk — verified via FILE CONTENTS only, never via any returned/inspectable array (the sink exposes only append() and summary(), no internal state)', () => {
    const sink = makeStatementSink(dir, 'TICK', ADDR, 500, false);
    const total = 3000;
    const perChunk = 7; // deliberately not a divisor of statementsPerFile, to exercise real rotation arithmetic across many small, uneven calls (simulating one real fetched chunk each)
    let written = 0;
    while (written < total) {
      const chunk: string[] = [];
      for (let i = 0; i < perChunk && written < total; i++, written++) chunk.push(`S${written}`);
      sink.append(chunk);
    }
    expect(written).toBe(total);

    const files = filesSorted();
    expect(files).toHaveLength(6); // 3000 / 500 per file, exactly
    const allBodies = files.flatMap(fileBody);
    expect(allBodies).toEqual(Array.from({ length: total }, (_, i) => `S${i}`));
    for (let i = 0; i < files.length - 1; i++) expect(fileBody(files[i])).toHaveLength(500); // every file but the last holds EXACTLY the cap
    expect(sink.summary()).toEqual({ filesWritten: 6, statementsWritten: total });
  });

  it('--dry-run: counts are tracked identically to a real run, but nothing ever touches disk', () => {
    const sink = makeStatementSink(dir, 'TICK', ADDR, 5, true);
    sink.append(['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7']);
    expect(sink.summary()).toEqual({ filesWritten: 2, statementsWritten: 7 });
    expect(readdirSync(dir)).toEqual([]);
  });

  // The ticker is the on-chain symbol() of an onboarded token, chosen by whoever deployed it.
  describe('attacker-chosen ticker', () => {
    it('a ticker containing ../ cannot place the file outside --out-dir', () => {
      const outDir = path.join(dir, 'out');
      mkdirSync(outDir);
      const sink = makeStatementSink(outDir, '../escaped/x', ADDR, 10, false);
      sink.append(['S1']);
      expect(readdirSync(dir).sort()).toEqual(['out']);
      const files = readdirSync(outDir);
      expect(files).toEqual([`escapedx-${ADDR}-part001.sql`]);
    });

    it('builds the file name from [a-z0-9] of the ticker plus the hex address only', () => {
      const sink = makeStatementSink(dir, 'BRK.B', ADDR, 10, false);
      sink.append(['S1']);
      expect(readdirSync(dir)).toEqual([`brkb-${ADDR}-part001.sql`]);
    });

    it('never writes the ticker into the SQL text, so a newline in it cannot start a statement', () => {
      const evil = 'AAPL\nUPDATE integrity_incidents SET resolved=1;DELETE FROM anomalies;\n--';
      const sink = makeStatementSink(dir, evil, ADDR, 10, false);
      sink.append(['S1']);
      const [file] = readdirSync(dir);
      const raw = readFileSync(path.join(dir, file), 'utf8');
      expect(raw).not.toContain('UPDATE');
      expect(raw).not.toContain('AAPL');
      const header = raw.slice(0, raw.indexOf('\n\n')).split('\n');
      for (const line of header) expect(line.startsWith('--')).toBe(true);
      expect(raw).toContain(ADDR);
    });

    it('refuses an address that is not 0x + 40 hex characters', () => {
      expect(() => makeStatementSink(dir, 'TICK', '0x../../x', 10, false)).toThrow(/address/);
      expect(() => makeStatementSink(dir, 'TICK', '0xaddr', 10, true)).toThrow(/address/);
    });
  });
});
