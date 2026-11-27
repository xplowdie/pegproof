import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// ROOT suite (plain node environment, fs/child_process allowed) — collector/test/* runs under
// @cloudflare/vitest-pool-workers and cannot shell out to `npx tsx`, same reasoning as
// replay-detectors.test.ts's own module doc comment. This is scripts/backfill-buckets.ts's own
// proof-of-life: a small, hand-computed fixture of 6 events across 2
// buckets, run through the real CLI, asserting the emitted SQL contains exactly 2 UPSERTs with the
// correct bigint sums (string-match on concrete values).
describe('backfill-buckets script (fixture)', () => {
  it('emits exactly 2 UPSERTs with the correct bigint sums for a 6-event, 2-bucket dump', () => {
    const BUCKET_BLOCKS = 36_000;
    const bucket5From = 5 * BUCKET_BLOCKS; // 180_000
    const bucket7From = 7 * BUCKET_BLOCKS; // 252_000

    const rows = [
      // token 1, bucket 5: 2 mints (3 + 4 tokens) + 1 burn (1 token)
      { token_id: 1, kind: 'mint', value: (3n * 10n ** 18n).toString(), block: bucket5From },
      { token_id: 1, kind: 'mint', value: (4n * 10n ** 18n).toString(), block: bucket5From + 10 },
      { token_id: 1, kind: 'burn', value: (1n * 10n ** 18n).toString(), block: bucket5From + 20 },
      // token 2, bucket 7: 2 issues (2 + 5 tokens) + 1 redeem (1 token)
      { token_id: 2, kind: 'issue', value: (2n * 10n ** 18n).toString(), block: bucket7From },
      { token_id: 2, kind: 'issue', value: (5n * 10n ** 18n).toString(), block: bucket7From + 10 },
      { token_id: 2, kind: 'redeem', value: (1n * 10n ** 18n).toString(), block: bucket7From + 20 },
    ];

    const dir = mkdtempSync(path.join(tmpdir(), 'backfill-buckets-'));
    const dumpPath = path.join(dir, 'events.json');
    const outDir = path.join(dir, 'out');
    writeFileSync(dumpPath, JSON.stringify(rows));

    const out = execFileSync(
      'npx',
      ['tsx', 'collector/scripts/backfill-buckets.ts', '--dump', dumpPath, '--out-dir', outDir, '--cursor', '1000000', '--as-of', '2026-09-15T00:00:00.000Z'],
      { encoding: 'utf8' }
    );
    expect(out).toMatch(/6 event row\(s\) -> 2 bucket\(s\)/);

    const files = readdirSync(outDir).sort();
    expect(files).toEqual(['buckets-0001.sql']);

    const sql = readFileSync(path.join(outDir, files[0]), 'utf8');
    const upsertCount = (sql.match(/INSERT INTO events_buckets/g) ?? []).length;
    expect(upsertCount).toBe(2);

    // token 1, bucket 5: mint_count=2, mint_amount=7e18, burn_count=1, burn_amount=1e18
    expect(sql).toContain(
      `INSERT INTO events_buckets (token_id, bucket, mint_count, mint_amount, burn_count, burn_amount, issue_count, issue_amount, redeem_count, redeem_amount, updated_at) VALUES (1, 5, 2, '7000000000000000000', 1, '1000000000000000000', 0, '0', 0, '0', '2026-09-15T00:00:00.000Z')`
    );
    // token 2, bucket 7: issue_count=2, issue_amount=7e18, redeem_count=1, redeem_amount=1e18
    expect(sql).toContain(
      `INSERT INTO events_buckets (token_id, bucket, mint_count, mint_amount, burn_count, burn_amount, issue_count, issue_amount, redeem_count, redeem_amount, updated_at) VALUES (2, 7, 0, '0', 0, '0', 2, '7000000000000000000', 1, '1000000000000000000', '2026-09-15T00:00:00.000Z')`
    );
    expect(sql).toContain('ON CONFLICT(token_id, bucket) DO UPDATE SET');
  }, 30_000);

  it('kind=transfer rows never enter a bucket (dropped by the shared groupEventsIntoBuckets, same as materializeTick)', () => {
    const rows = [
      { token_id: 1, kind: 'mint', value: (1n * 10n ** 18n).toString(), block: 0 },
      { token_id: 1, kind: 'transfer', value: (1000n * 10n ** 18n).toString(), block: 10 },
    ];

    const dir = mkdtempSync(path.join(tmpdir(), 'backfill-buckets-'));
    const dumpPath = path.join(dir, 'events.json');
    const outDir = path.join(dir, 'out');
    writeFileSync(dumpPath, JSON.stringify(rows));

    execFileSync('npx', ['tsx', 'collector/scripts/backfill-buckets.ts', '--dump', dumpPath, '--out-dir', outDir, '--cursor', '1000000'], { encoding: 'utf8' });

    const files = readdirSync(outDir);
    const sql = readFileSync(path.join(outDir, files[0]), 'utf8');
    expect((sql.match(/INSERT INTO events_buckets/g) ?? []).length).toBe(1);
    expect(sql).toContain(`VALUES (1, 0, 1, '1000000000000000000', 0, '0', 0, '0', 0, '0',`);
  }, 30_000);

  it('leaves out buckets not fully below the cursor minus one bucket, and says so', () => {
    const BB = 36_000;
    // cursor in bucket 10: bucket 8 (ends at 9*BB) is the newest safe one, 9 and 10 are the live pass's
    const cursor = 10 * BB + 5;
    const rows = [7, 8, 9, 10].map((b) => ({ token_id: 1, kind: 'mint', value: '1', block: b * BB + 1 }));
    const dir = mkdtempSync(path.join(tmpdir(), 'backfill-buckets-'));
    const dumpPath = path.join(dir, 'events.json');
    const outDir = path.join(dir, 'out');
    writeFileSync(dumpPath, JSON.stringify(rows));
    const run = (extra: string[]) =>
      execFileSync('npx', ['tsx', 'collector/scripts/backfill-buckets.ts', '--dump', dumpPath, '--out-dir', outDir, ...extra], { encoding: 'utf8' });
    const out = run(['--cursor', String(cursor)]);
    const sql = readFileSync(path.join(outDir, 'buckets-0001.sql'), 'utf8');
    expect((sql.match(/INSERT INTO events_buckets/g) ?? []).length).toBe(2);
    expect(sql).toMatch(/VALUES \(1, 7,/);
    expect(sql).toMatch(/VALUES \(1, 8,/);
    expect(sql).not.toMatch(/VALUES \(1, 9,/);
    expect(sql).not.toContain('safe to overlap');
    expect(out).toMatch(/left 2 bucket\(s\) out.*bucket 9, 10/);
    // without --cursor the newest dumped block stands in for it
    run([]);
    const sql2 = readFileSync(path.join(outDir, 'buckets-0001.sql'), 'utf8');
    expect((sql2.match(/INSERT INTO events_buckets/g) ?? []).length).toBe(2);
  }, 30_000);

  it('exits nonzero on a malformed dump row instead of silently emitting wrong SQL', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'backfill-buckets-'));
    const dumpPath = path.join(dir, 'bad-events.json');
    writeFileSync(dumpPath, JSON.stringify([{ token_id: 1, kind: 'mint', value: 'not-a-bigint', block: 0 }]));

    expect(() =>
      execFileSync('npx', ['tsx', 'collector/scripts/backfill-buckets.ts', '--dump', dumpPath, '--out-dir', path.join(dir, 'out')], {
        encoding: 'utf8',
      })
    ).toThrow();
  }, 30_000);

  it('requires --dump and --out-dir', () => {
    expect(() => execFileSync('npx', ['tsx', 'collector/scripts/backfill-buckets.ts'], { encoding: 'utf8' })).toThrow();
  }, 30_000);
});
