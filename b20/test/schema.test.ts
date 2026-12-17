import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import { USE_EVENTS } from '../src/core/uses.js';
import { CONTROL_ID_SQL, USES_SQL } from '../src/public-summary-store.js';

const db = (env as { DB: D1Database }).DB;

const TABLES: Record<string, string[]> = {
  b20_tokens: [
    'address', 'symbol', 'name', 'decimals', 'isin', 'aave', 'first_mint_date', 'listed_multiplier', 'listed_total_supply',
    'paused_features', 'backfilled_to', 'backfill_target', 'first_seen_at', 'last_listed_at',
  ],
  b20_logs: ['id', 'block', 'block_time', 'tx_hash', 'log_index', 'address', 'event', 'args', 'tx_from', 'tx_to', 'subject'],
  b20_cursor: ['id', 'start_block', 'last_block', 'updated_at'],
  b20_state: ['address', 'block', 'block_time', 'total_supply', 'ui_multiplier', 'new_ui_multiplier', 'effective_at'],
  b20_allowance_state: ['token', 'caller', 'block', 'block_time', 'available', 'max_allowance'],
  b20_checks: ['address', 'check_name', 'as_of_block', 'result', 'updated_at'],
  b20_list_check: ['id', 'last_check_day', 'last_ok_at', 'consecutive_failures', 'tokens'],
  b20_meta: ['key', 'value'],
  b20_public_summary: ['id', 'json', 'list_day', 'built_at'],
  b20_public_summary_inputs: ['id', 'takes', 'control_id', 'list_day', 'uses'],
  b20_off_list: ['address', 'creator', 'created_block', 'found_at'],
  b20_market: ['id', 'json', 'built_at'],
  b20_market_daily: ['day', 'total_usd', 'priced', 'tokens', 'built_at'],
};

describe('b20 schema', () => {
  beforeAll(async () => {
    await applySchema(db);
  });

  it('every table exists with its columns in order', async () => {
    for (const [table, columns] of Object.entries(TABLES)) {
      const info = (await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results ?? [];
      expect(info.map((c) => c.name), table).toEqual(columns);
    }
  });

  it('a log replayed with the same (tx_hash, log_index) is stored once', async () => {
    const insert = () =>
      db
        .prepare(
          "INSERT OR IGNORE INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject) VALUES (1, 2, '0xaa', 0, '0xb2', 'Transfer', '{}', '0xb2')"
        )
        .run();
    await insert();
    await insert();
    const n = await db.prepare('SELECT COUNT(*) AS n FROM b20_logs').first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it('b20_checks accepts only the six check names', async () => {
    await expect(
      db.prepare("INSERT INTO b20_checks (address, check_name, as_of_block, result, updated_at) VALUES ('0xb2', 'other', 1, '{}', 'x')").run()
    ).rejects.toThrow();
    await db.prepare("INSERT INTO b20_checks (address, check_name, as_of_block, result, updated_at) VALUES ('0xb2', 'supply', 1, '{}', 'x')").run();
  });

  it('logs are indexed by (address, block) and by (subject, block)', async () => {
    const idx = (await db.prepare('PRAGMA index_list(b20_logs)').all<{ name: string }>()).results ?? [];
    const cols = await Promise.all(idx.map(async (i) => ((await db.prepare(`PRAGMA index_info(${i.name})`).all<{ name: string }>()).results ?? []).map((c) => c.name)));
    expect(cols.some((c) => c.join(',') === 'address,block')).toBe(true);
    expect(cols.some((c) => c.join(',') === 'subject,block')).toBe(true);
  });
  it('the control-log index lists exactly the events the record reads, and both its reads use it', async () => {
    const sql = (await db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_b20_logs_control_subject'").first<{ sql: string }>())!.sql;
    expect(sql).toMatch(/\(id, subject\)/);
    expect([...sql.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort()).toEqual([...USE_EVENTS].sort());
    for (const q of [USES_SQL, CONTROL_ID_SQL]) {
      const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${q}`).all<{ detail: string }>()).results ?? [];
      expect(plan.map((r) => r.detail).join(' ')).toContain('idx_b20_logs_control_subject');
    }
  });
});
