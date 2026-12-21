import { describe, it, expect } from 'vitest';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
// @ts-ignore
import migration from '../migrations/2026-09-remote-applied.sql?raw';
// @ts-ignore
import statusAndMultipliers from '../migrations/2026-10-status-and-multipliers.sql?raw';
// @ts-ignore
import detectorLock from '../migrations/2026-10-detector-lock.sql?raw';
// @ts-ignore
import registrySeedHash from '../migrations/2026-10-registry-seed-hash.sql?raw';
// @ts-ignore
import historyBackfill from '../migrations/2026-10-history-backfill.sql?raw';
// @ts-ignore
import mcpUsage from '../migrations/2026-11-mcp-usage.sql?raw';
// @ts-ignore
import anomaliesRuleState from '../migrations/2026-11-anomalies-rule-state.sql?raw';
// @ts-ignore
import controlEvents from '../migrations/2026-11-control-events.sql?raw';
// @ts-ignore
import multiplierEvents from '../migrations/2026-12-multiplier-events.sql?raw';

// The migration file is a REPLAYABLE ARTIFACT, not a logbook: it is read top to bottom and every
// uncommented line executes. Two defects of that kind shipped on 2026-10-05 and are pinned here.
//
//   1. A `DROP TABLE IF EXISTS label_reviews;` was appended AFTER the CREATE, as a note describing
//      what had been typed at the console. On replay it left no table at all, and against a
//      database holding reviews it would have destroyed the audit trail the integrity system
//      exists to produce.
//   2. A superseded CREATE for the same table sat earlier in the file. Because both used
//      IF NOT EXISTS, the EARLIER (defective) definition won and the corrected one became a
//      silent no-op — the failure mode that gives no error at all.
//
// Both reduce to one rule, which these tests enforce: strip the comments, and what remains must
// create each table exactly once, in the shape schema.sql declares, and never drop it afterwards.

function executable(sql: string): string {
  return (sql as string)
    .split('\n')
    .filter((l) => l.trim() && !l.trim().startsWith('--'))
    .join('\n');
}

function tableBody(sql: string, table: string): string | null {
  const m = new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?${table}\\s*\\(([\\s\\S]*?)\\n\\);`).exec(sql);
  return m ? m[1].replace(/\s+/g, ' ').trim() : null;
}

const MIG = executable(migration as string);
const SCH = executable(schema as string);

describe('migration file replay safety', () => {
  // Ordered CREATE/DROP sequence per table, as a replay would execute them.
  function ops(sql: string): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const m of sql.matchAll(/(CREATE|DROP) TABLE (?:IF NOT EXISTS |IF EXISTS )?(\w+)/g)) {
      const [, op, table] = m;
      if (!out.has(table)) out.set(table, []);
      out.get(table)!.push(op);
    }
    return out;
  }

  // Rule A — no silent shadowing. Two CREATEs with no DROP between them means the SECOND never
  // runs (IF NOT EXISTS), so a corrected definition placed after an older one is a no-op and the
  // replayed database keeps the old shape. No error is raised; this is why it must be a test.
  it('never has two CREATEs of a table without a DROP between them', () => {
    const offenders: string[] = [];
    for (const [table, seq] of ops(MIG)) {
      for (let i = 1; i < seq.length; i++) {
        if (seq[i] === 'CREATE' && seq[i - 1] === 'CREATE') offenders.push(table);
      }
    }
    expect(offenders).toEqual([]);
  });

  // Rule B — a replay ends with every table present. DROP is legitimate as part of a recreate
  // (ingest_dirty's primary key change, which SQLite cannot ALTER), so what matters is not that a
  // DROP exists but that it is not the LAST thing said about a table.
  it('leaves every table existing at the end of a replay', () => {
    const dropped: string[] = [];
    for (const [table, seq] of ops(MIG)) {
      if (seq[seq.length - 1] === 'DROP') dropped.push(table);
    }
    expect(dropped).toEqual([]);
  });

  // The legitimate recreate must keep passing, or the rules above have been drawn too tightly.
  it('permits the documented DROP-then-CREATE recreate', () => {
    expect(ops(MIG).get('ingest_dirty')).toEqual(['CREATE', 'DROP', 'CREATE']);
  });

  // The review tables are the audit trail; a replayed database must match the declared schema
  // exactly, or a fresh deploy silently differs from production.
  it.each(['label_reviews', 'public_labels', 'robinhood_list_check', 'public_status_daily', 'robinhood_token_multipliers', 'collector_leases', 'collector_meta', 'mcp_usage', 'control_events', 'multiplier_events'])('%s matches schema.sql exactly', (table) => {
    const mig = tableBody(MIG, table);
    const sch = tableBody(SCH, table);
    expect(mig).not.toBeNull();
    expect(sch).not.toBeNull();
    expect(mig).toBe(sch);
  });

  // The file the owner runs for sections 19 and 20 must be exactly those sections' statements, so
  // the logbook and what was applied cannot drift apart.
  it('2026-10-status-and-multipliers.sql is exactly sections 19 and 20, statement for statement', () => {
    const statements = (sql: string) =>
      executable(sql)
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const raw = migration as string;
    const sections = raw.slice(raw.indexOf('-- 19. (2026-10-13)'), raw.indexOf('-- 21. (2026-10-15)'));
    expect(statements(statusAndMultipliers as string)).toEqual(statements(sections));
    expect(statements(statusAndMultipliers as string)).toHaveLength(5);
  });

  it('2026-10-detector-lock.sql is exactly section 21, statement for statement', () => {
    const statements = (sql: string) =>
      executable(sql)
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const raw = migration as string;
    const section = raw.slice(raw.indexOf('-- 21. (2026-10-15)'), raw.indexOf('-- 22. (2026-10-15)'));
    expect(statements(detectorLock as string)).toEqual(statements(section));
    expect(statements(detectorLock as string)).toHaveLength(1);
  });

  it('2026-10-registry-seed-hash.sql is exactly section 22, statement for statement', () => {
    const statements = (sql: string) =>
      executable(sql)
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const raw = migration as string;
    const section = raw.slice(raw.indexOf('-- 22. (2026-10-15)'), raw.indexOf('-- 23. (2026-10-30)'));
    expect(statements(registrySeedHash as string)).toEqual(statements(section));
    expect(statements(registrySeedHash as string)).toHaveLength(1);
  });

  it('2026-10-history-backfill.sql is exactly section 23, statement for statement', () => {
    const statements = (sql: string) =>
      executable(sql)
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const raw = migration as string;
    expect(raw.indexOf('-- 23. (2026-10-30)')).toBeGreaterThan(0);
    const section = raw.slice(raw.indexOf('-- 23. (2026-10-30)'), raw.indexOf('-- 24. (2026-11-05)'));
    expect(statements(historyBackfill as string)).toEqual(statements(section));
    expect(statements(historyBackfill as string)).toHaveLength(2);
  });

  it('2026-11-mcp-usage.sql is exactly section 24, statement for statement', () => {
    const statements = (sql: string) =>
      executable(sql)
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const raw = migration as string;
    expect(raw.indexOf('-- 24. (2026-11-05)')).toBeGreaterThan(0);
    const section = raw.slice(raw.indexOf('-- 24. (2026-11-05)'), raw.indexOf('-- 25. (2026-11-09)'));
    expect(statements(mcpUsage as string)).toEqual(statements(section));
    expect(statements(mcpUsage as string)).toHaveLength(1);
  });

  it('2026-11-anomalies-rule-state.sql is exactly section 25, statement for statement', () => {
    const statements = (sql: string) =>
      executable(sql)
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const raw = migration as string;
    expect(raw.indexOf('-- 25. (2026-11-09)')).toBeGreaterThan(0);
    const section = raw.slice(raw.indexOf('-- 25. (2026-11-09)'), raw.indexOf('-- 26. (2026-11-18)'));
    expect(statements(anomaliesRuleState as string)).toEqual(statements(section));
    expect(statements(anomaliesRuleState as string)).toEqual(['CREATE INDEX IF NOT EXISTS idx_anomalies_rule_state ON anomalies(rule, state)']);
  });

  // The specific defect: label_id must stay nullable. An incident closure has no label, so a
  // NOT NULL here forces every closure to invent a meaningless label row.
  it('label_reviews.label_id is nullable in the executable migration', () => {
    expect(MIG).not.toMatch(/label_id INTEGER NOT NULL/);
  });

  // Self-tests: both rules must be able to fail, or a green run proves nothing. These replay the
  // two defects that actually shipped.
  it('Rule A fires on a shadowed redefinition', () => {
    const planted = 'CREATE TABLE IF NOT EXISTS w (a INTEGER);\nCREATE TABLE IF NOT EXISTS w (b INTEGER);';
    const seq = ops(planted).get('w');
    expect(seq).toEqual(['CREATE', 'CREATE']);
  });

  it('Rule B fires on a trailing drop', () => {
    const planted = 'CREATE TABLE IF NOT EXISTS w (a INTEGER);\nDROP TABLE IF EXISTS w;';
    const seq = ops(planted).get('w')!;
    expect(seq[seq.length - 1]).toBe('DROP');
  });

  it('2026-11-control-events.sql is exactly section 26, statement for statement', () => {
    const statements = (sql: string) =>
      executable(sql)
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const raw = migration as string;
    expect(raw.indexOf('-- 26. (2026-11-18)')).toBeGreaterThan(0);
    const section = raw.slice(raw.indexOf('-- 26. (2026-11-18)'), raw.indexOf('-- 27. (2026-12-17)'));
    expect(statements(controlEvents as string)).toEqual(statements(section));
    expect(statements(controlEvents as string)).toHaveLength(2);
  });

  it('2026-12-multiplier-events.sql is exactly section 27, statement for statement', () => {
    const statements = (sql: string) =>
      executable(sql)
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const raw = migration as string;
    expect(raw.indexOf('-- 27. (2026-12-17)')).toBeGreaterThan(0);
    const section = raw.slice(raw.indexOf('-- 27. (2026-12-17)'));
    expect(statements(multiplierEvents as string)).toEqual(statements(section));
    expect(statements(multiplierEvents as string)).toHaveLength(1);
  });
});
