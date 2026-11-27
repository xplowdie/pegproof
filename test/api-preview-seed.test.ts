import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRegistryTokens, previewSeedSql } from '../api/scripts/preview-seed.js';

const NOW = Date.parse('2026-10-07T12:00:00.000Z');
/** Local D1 rejects a longer statement with SQLITE_TOOBIG. */
const STATEMENT_LIMIT = 100_000;

/** The first single-quoted SQL literal in a statement, unescaped. */
const literal = (s: string) => /'((?:[^']|'')*)'/.exec(s)![1].replace(/''/g, "'");

describe('local preview seed', () => {
  const tokens = loadRegistryTokens();
  const sql = previewSeedSql(NOW, tokens, { clean: false });
  const statements = sql.trim().split('\n');

  it('keeps every statement under the local D1 limit', () => {
    for (const s of statements) expect(Buffer.byteLength(s, 'utf8')).toBeLessThan(STATEMENT_LIMIT);
  });

  it('refuses, before anything is cleared, a database that holds collector data (production)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'seedguard-'));
    const run = (withSnapshot: boolean) => {
      const db = join(dir, `${withSnapshot ? 'prod' : 'local'}.sqlite`);
      const tables = statements.slice(1, 9).map((d) => d.replace(/^DELETE FROM (\w+);$/, '$1'));
      const create = ['balance_snapshots', ...tables].map((t) => `CREATE TABLE ${t} (id INTEGER);`).join(' ');
      execFileSync('sqlite3', [db, `${create} INSERT INTO tokens VALUES (1);${withSnapshot ? ' INSERT INTO balance_snapshots VALUES (1);' : ''}`]);
      let failed = false;
      try { execFileSync('sqlite3', ['-bail', db], { input: statements.slice(0, 9).join('\n'), stdio: ['pipe', 'pipe', 'pipe'] }); } catch { failed = true; }
      const left = execFileSync('sqlite3', [db, 'SELECT count(*) FROM tokens']).toString().trim();
      return { failed, left };
    };
    expect(run(true)).toEqual({ failed: true, left: '1' });
    expect(run(false).left).toBe('0');
    // Six sqlite3 processes: about 3s alone, past vitest's 5s default under the full suite's load.
  }, 20_000);

  it('starts by clearing the tables it fills, children before tokens', () => {
    expect(statements.slice(1, 9)).toEqual([
      'DELETE FROM public_weekly_reports;',
      'DELETE FROM public_site_series;',
      'DELETE FROM public_site_snapshot;',
      'DELETE FROM public_token_series;',
      'DELETE FROM token_history_proof;',
      'DELETE FROM events;',
      'DELETE FROM public_token_summary;',
      'DELETE FROM tokens;',
    ]);
  });

  it('writes the site snapshot in pieces that reassemble into JSON covering every registry token', () => {
    const pieces = statements.filter((s) => s.startsWith('INSERT INTO public_site_snapshot') || s.startsWith('UPDATE public_site_snapshot'));
    expect(pieces.length).toBeGreaterThan(1);
    const json = JSON.parse(pieces.map(literal).join(''));
    expect(json.tokens.length).toBe(tokens.length);
    expect(json.history.total).toBe(tokens.length);
    // As the collector writes it (materialize.ts): the overview's stamp reads the oldest check and the blocks compared.
    expect(json.history).toMatchObject({ oldest_checked_at: json.history.checked_at, oldest_snap_block: json.as_of_block, newest_snap_block: json.as_of_block });
    // Robinhood's record of use as the collector writes it (control-record.ts), with the 2026-11-18 counts.
    expect(json.control).toMatchObject({ complete: true, read_through_block: json.as_of_block, blocked: { events: 247, addresses: 178, unblocked: 3 }, paused: { count: 1 }, code: { changes: 0 } });
    expect(json.control.blocked.still_blocked).toHaveLength(175);
    expect(json.control.blocked.still_blocked_count).toBe(175);
    expect(json.control.burns).toMatchObject({ total: 119_209, from_own: 119_209, other_accounts: [] });
  });

  it('is the same SQL for the same clock, and --clean leaves no finding', () => {
    expect(previewSeedSql(NOW, tokens, { clean: false })).toBe(sql);
    expect(sql).toContain('r0b_divergence');
    expect(sql).toContain("'mismatch'");
    const clean = previewSeedSql(NOW, tokens, { clean: true });
    expect(clean).not.toContain('r0b_divergence');
    expect(clean).not.toContain("'mismatch'");
    expect(clean).not.toContain('"status":"mismatch"');
  });
});
