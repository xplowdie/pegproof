/// <reference path="../collector/worker-configuration.d.ts" />
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { FLAT_BAND_PCT } from '../collector/src/site-aggregates.js';
import { MAX_SERIES_POINTS, SPARKLINE_POINTS } from '../collector/src/token-series.js';
import { HOURLY_STALE_MS } from '../collector/src/snapshots.js';
import { PARTIAL_SLACK_BLOCKS as COLLECTOR_PARTIAL_SLACK_BLOCKS } from '../collector/src/materialize.js';
import { PARTIAL_SLACK_BLOCKS as DOCS_PARTIAL_SLACK_BLOCKS } from '../api/src/docs.js';

/**
 * `api/src/docs.ts` (the public `/docs` contract page) states `PARTIAL_SLACK_BLOCKS` as a
 * restated fact rather than an import — that constant lives in
 * `collector/src/materialize.ts`, a module that also carries the materializer's own D1 writes and
 * is ambient-typed against Workers' `D1Database`/`D1PreparedStatement` globals `api/`'s own
 * program doesn't declare, so importing it into the public worker's dependency graph for one
 * number would pull in code (and write statements) that read-only, publicly-served surface is
 * supposed to hold none of.
 *
 * A number copied into prose with no link back to its source is the exact shape of this project's
 * worst defect to date: an emission/burn classifier was hand-copied across packages, the original
 * later gained two platform-address checks, and the uncorrected copy silently kept classifying
 * real issuance/redemption flows as ordinary transfers — rewriting history with rows missing,
 * feeding both the integrity checks and the published numbers, while being labelled "kept honest
 * by a cross-check test" that didn't actually check anything against the original.
 *
 * This test is that cross-check, done for real: it runs where `api/`'s own suite cannot (`api/`
 * and `collector/` both run under `@cloudflare/vitest-pool-workers`, which cannot import an
 * ambient-Workers-typed module from the OTHER package's own program the way plain node can — same
 * "ROOT suite... can import collector TypeScript directly, unlike the pool-workers environment"
 * reasoning already established by test/backfill-buckets.test.ts's own doc comment), so the
 * comparison lives in THIS repo-root, plain-node suite instead, which can import both sides
 * directly. If `/docs`'s restated figure and the collector's real constant ever diverge, THIS
 * test fails — the restatement is never trusted on the strength of its own comment alone.
 *
 * The `/// <reference>` above is NOT scoped to this file alone — ambient `.d.ts` declarations are
 * global the moment ANY file in a TypeScript program references them, so once this file is part
 * of the root suite's program, `D1Database`/`D1PreparedStatement`/`Env` become visible to every
 * OTHER file `tsc` also happens to pull in for that same run (verified: `collector/src/
 * materialize.ts`, needed directly by this file's own import above, and `api/src/reads.ts`,
 * needed transitively via `api/src/docs.ts`'s import of `formatBlockCount` from
 * `render/index-page.ts` — removing this reference breaks type-checking in BOTH of those files,
 * not just in this one). Judged acceptable here, not "scoped and therefore harmless": these are
 * compile-time-only types in a `noEmit` program that is never bundled or shipped, so the leak can
 * never become a runtime defect; and empirically (confirmed by adding and removing the reference)
 * the only files in the root suite that currently need these ambient types are exactly the ones
 * THIS file's own import graph already reaches — nothing else in the root suite silently depends
 * on the leak today, so it isn't currently masking a missing type declaration anywhere else. A
 * FUTURE root test file that itself imports Workers-typed code would get these types "for free"
 * from this reference instead of needing its own — a narrow, compile-time-only risk, and a much
 * smaller one than the alternative this reference exists to avoid: importing `materialize.ts`
 * (with its D1 writes) into `api/`'s own deployed, publicly-served Workers bundle.
 */
describe("docs.ts's restated numbers stay honest against their real source", () => {
  it('PARTIAL_SLACK_BLOCKS: /docs states the same figure collector/src/materialize.ts actually enforces', () => {
    expect(DOCS_PARTIAL_SLACK_BLOCKS).toBe(COLLECTOR_PARTIAL_SLACK_BLOCKS);
  });

  it('METHODOLOGY.md states the flat band the aggregates actually use', () => {
    const doc = readFileSync(new URL('../METHODOLOGY.md', import.meta.url), 'utf8');
    expect(doc).toContain(`exceeds ${FLAT_BAND_PCT} percent either way`);
  });

  it('METHODOLOGY.md states the series bound the collector actually uses', () => {
    const doc = readFileSync(new URL('../METHODOLOGY.md', import.meta.url), 'utf8');
    expect(doc).toContain(`A series longer than ${MAX_SERIES_POINTS} points`);
  });

  it('METHODOLOGY.md states the sparkline length the collector actually uses', () => {
    const doc = readFileSync(new URL('../METHODOLOGY.md', import.meta.url), 'utf8');
    expect(doc).toContain(`the last ${SPARKLINE_POINTS} points`);
  });

  it('METHODOLOGY.md states the hourly cadence of the full-history check in minutes', () => {
    const doc = readFileSync(new URL('../METHODOLOGY.md', import.meta.url), 'utf8');
    expect(doc).toContain(`less than ${HOURLY_STALE_MS / 60_000} minutes old`);
  });

  it('METHODOLOGY.md states the slack and bucket size in blocks, as the collector uses them', () => {
    const doc = readFileSync(new URL('../METHODOLOGY.md', import.meta.url), 'utf8');
    expect(doc).toContain(`allowed ${COLLECTOR_PARTIAL_SLACK_BLOCKS.toLocaleString('en-US')} blocks`);
  });

  it('METHODOLOGY.md gives values in words, never code constant names', () => {
    const doc = readFileSync(new URL('../METHODOLOGY.md', import.meta.url), 'utf8');
    expect(doc.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g) ?? []).toEqual([]);
  });
});
