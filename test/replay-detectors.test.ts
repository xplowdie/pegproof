import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// ROOT suite (plain node environment, fs/child_process allowed) — collector/test/* runs under
// @cloudflare/vitest-pool-workers and cannot shell out to `npx tsx`. This is the offline replay
// harness's own proof-of-life: a small, hand-computed fixture that exercises the
// harness end to end (argv parsing, dump loading, the shared r1Evaluate math, the rate-contract
// exit code) without touching D1 or a real production dump — that is a separate manual step.
describe('replay-detectors rate-contract harness', () => {
  it('flags the planted outlier and honors --max-total', () => {
    // Fixture: 60 mint events on token 1, value ramping 0..0.59 tokens (block ascending, log_index
    // 0), then ONE planted outlier at 600 tokens. Background values are deliberately kept BELOW
    // R1's flat 1-token floor (R1_FLOOR_TOKENS) — with a mature (n>=50) but otherwise routine-scale
    // history, R1's absolute-floor gate applies REGARDLESS of history size (see detect-rules.ts's
    // runR1 doc comment: "Absolute floor gate ALWAYS applies"), so every one of these 60 events is
    // filtered out before ever reaching the sparse-vs-z-score branch, and none of them flags. (A
    // background scaled AT or above 1 token would instead flag on the sparse path for every one of
    // the first R1_HISTORY_MIN_N events, before the population is even large enough for the
    // z-score to apply — the wrong shape for a "one planted outlier" fixture.) Once all 60 are in
    // its history, the outlier's own floor is max(1 token, R1_FLOOR_MULTIPLIER(3) x 0.59 = 1.77
    // tokens) = 1.77 tokens — comfortably cleared by 600 — and its z-score against this history
    // (mean=0.295, std=0.173 tokens) is in the thousands, far past R1_Z_THRESHOLD.
    const rows: unknown[] = [];
    for (let i = 0; i < 60; i++) {
      rows.push({
        token_id: 1,
        kind: 'mint',
        value: (BigInt(i) * 10n ** 16n).toString(), // 0, 0.01, ..., 0.59 tokens
        block: 1000 + i * 10,
        tx_hash: `0x${i.toString(16).padStart(4, '0')}`,
        log_index: 0,
      });
    }
    rows.push({
      token_id: 1,
      kind: 'mint',
      value: (600n * 10n ** 18n).toString(),
      block: 2000,
      tx_hash: '0xoutlier',
      log_index: 0,
    });

    const dir = mkdtempSync(path.join(tmpdir(), 'replay-'));
    const dump = path.join(dir, 'events.json');
    writeFileSync(dump, JSON.stringify(rows));

    // exit 0 under contract (default --max-total 50, and this dump's single signal is well under
    // both the total and the per-token rate).
    const out = execFileSync('npx', ['tsx', 'collector/scripts/replay-detectors.ts', '--dump', dump], { encoding: 'utf8' });
    expect(out).toMatch(/R1 total: 1\b/);
    expect(out).toMatch(/PASS: R1 rate contract satisfied/);

    // exit 1 when the contract is forced impossible (a total of 1 already exceeds a --max-total of 0).
    expect(() =>
      execFileSync('npx', ['tsx', 'collector/scripts/replay-detectors.ts', '--dump', dump, '--max-total', '0'], { encoding: 'utf8' })
    ).toThrow();
  }, 30_000);

  it('mature same-scale history: a 60-event background at 100-120 tokens plus one 600-token outlier flags exactly the outlier (regression guard for the frozen-aggregate class)', () => {
    // The sibling fixture above deliberately keeps its background BELOW R1's flat floor, so it
    // never exercised the elevated (R1_FLOOR_MULTIPLIER x historic max) floor/z-score path with an
    // accumulating, same-scale-as-the-outlier history — exactly the blind spot that let the
    // frozen-aggregate bug (`history` mutated via `.push()` in
    // place, while r1Evaluate's r1AggregateCache memoized by array IDENTITY, so every call after
    // the first served the STALE empty-history aggregate) ship undetected: on the real production
    // dump this produced 36,705 signals (89% of all events) instead of the correct handful. This
    // fixture's background sits at the SAME order of magnitude as its own eventual outlier (100-120
    // tokens vs. 600) — under a frozen aggregate, every one of these 60 background events would
    // also flag (the bug this test guards against); under the fixed, mutation-safe cache, only the
    // genuine outlier (5x the true historic max of 120, comfortably clearing the
    // R1_FLOOR_MULTIPLIER x 120 = 360-token floor and a z-score in the hundreds) does.
    const rows: unknown[] = [];
    for (let i = 0; i < 30; i++) {
      rows.push({
        token_id: 2,
        kind: 'mint',
        value: (100n * 10n ** 18n).toString(),
        block: 3000 + i * 10,
        tx_hash: `0xmatlo${i.toString(16).padStart(3, '0')}`,
        log_index: 0,
      });
    }
    for (let i = 0; i < 30; i++) {
      rows.push({
        token_id: 2,
        kind: 'mint',
        value: (120n * 10n ** 18n).toString(),
        block: 3300 + i * 10,
        tx_hash: `0xmathi${i.toString(16).padStart(3, '0')}`,
        log_index: 0,
      });
    }
    rows.push({
      token_id: 2,
      kind: 'mint',
      value: (600n * 10n ** 18n).toString(),
      block: 4000,
      tx_hash: '0xmature-outlier',
      log_index: 0,
    });

    const dir = mkdtempSync(path.join(tmpdir(), 'replay-'));
    const dump = path.join(dir, 'events-mature.json');
    writeFileSync(dump, JSON.stringify(rows));

    const out = execFileSync('npx', ['tsx', 'collector/scripts/replay-detectors.ts', '--dump', dump], { encoding: 'utf8' });
    expect(out).toMatch(/R1 total: 1\b/);
    expect(out).toMatch(/PASS: R1 rate contract satisfied/);
  }, 30_000);

  it('exits 1 on a malformed dump row instead of silently producing a wrong verdict', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'replay-'));
    const dump = path.join(dir, 'bad-events.json');
    writeFileSync(dump, JSON.stringify([{ token_id: 1, kind: 'mint', value: 'not-a-bigint', block: 1, tx_hash: '0x0', log_index: 0 }]));

    expect(() => execFileSync('npx', ['tsx', 'collector/scripts/replay-detectors.ts', '--dump', dump], { encoding: 'utf8' })).toThrow();
  }, 30_000);

  it('requires --dump', () => {
    expect(() => execFileSync('npx', ['tsx', 'collector/scripts/replay-detectors.ts'], { encoding: 'utf8' })).toThrow();
  }, 30_000);
});
