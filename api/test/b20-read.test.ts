import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import b20Schema from '../../b20/schema.sql?raw';
// @ts-ignore - vitest pool-workers handles ?raw imports
import multSchema from '../../multiplier/schema.sql?raw';
// @ts-ignore - vitest pool-workers handles ?raw imports
import wranglerConfig from '../wrangler.jsonc?raw';
import { b20Enabled, readB20 } from '../src/b20-read.js';
import { multiplierEnabled, readMultiplierEvents } from '../src/mult-read.js';
import { MULT_READ_CAP } from '../../multiplier/src/public-read.js';
import type { Env } from '../src/env.js';
import { budgetDb } from './helpers/d1-budget.js';

const SOXX = '0x75742c18bc1f1c5c5f448f4c9d9c6f66dafaaa38';
const OTHER = '0x1111111111111111111111111111111111111111';

async function apply(db: D1Database, sql: string) {
  const text = sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
  for (const s of text.split(';').map((x) => x.trim()).filter(Boolean)) await db.prepare(s).run();
}

const summary = (version: number) => JSON.stringify({ version, built_at: '2026-11-10T00:00:00.000Z', list: { last_check_day: '2026-11-10', last_ok_at: null, tokens: 1 }, tokens: [] });

async function seedB20(json: string) {
  await apply(env.DB, b20Schema);
  await env.DB.prepare("INSERT INTO b20_public_summary (id, json, list_day, built_at) VALUES (1, ?, '2026-11-10', '2026-11-10T00:00:00.000Z')").bind(json).run();
  await env.DB.prepare("INSERT INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, 30000000, 38000000, '2026-11-10T00:05:00.000Z')").run();
}

const withDb = (over: Partial<Env>) => ({ ...env, ...over }) as Env;

describe('readB20', () => {
  it('off by default: no switch, no binding, no statement', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    expect(b20Enabled(withDb({ B20_DB: proxy }))).toBe(false);
    expect(await readB20(withDb({ B20_DB: proxy }))).toBeNull();
    expect(await readB20(withDb({ B20_DB: proxy, B20_PUBLIC: '0' }))).toBeNull();
    expect(await readB20(withDb({ B20_PUBLIC: '1', B20_DB: undefined }))).toBeNull();
    expect(counts.statements).toBe(0);
  });

  it('on: the summary and the cursor in one statement', async () => {
    await seedB20(summary(1));
    const { proxy, counts } = budgetDb(env.DB);
    const v = await readB20(withDb({ B20_DB: proxy, B20_PUBLIC: '1' }));
    expect(v?.summary?.list.last_check_day).toBe('2026-11-10');
    expect([v?.lastBlock, v?.cursorTime]).toEqual([38000000, '2026-11-10T00:05:00.000Z']);
    expect(counts.statements).toBe(1);
  });

  it('a summary of another version is no summary', async () => {
    await seedB20(summary(2));
    const v = await readB20(withDb({ B20_DB: env.DB, B20_PUBLIC: '1' }));
    expect(v?.summary).toBeNull();
    expect(v?.lastBlock).toBe(38000000);
  });

  it('a database without the tables is an empty view, not an error', async () => {
    expect(await readB20(withDb({ B20_DB: env.DB, B20_PUBLIC: '1' }))).toEqual({ summary: null, lastBlock: null, cursorTime: null });
  });
});

async function seedMult(rows: number, address = SOXX) {
  await apply(env.DB, multSchema);
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO mult_events (block, block_time, tx_hash, log_index, address, event, old, new, effective_at)
     SELECT 100 + i, 1790000000 + i, printf('0x%064x', i), 0, ?, 'UIMultiplierUpdated', '1000000000000000000', '3000000000000000000', 1790000000 + i FROM n`
  )
    .bind(rows, address)
    .run();
  await env.DB.prepare("INSERT INTO mult_cursor (id, last_block, updated_at, addresses_hash) VALUES (1, 110000000, '2026-11-10T00:05:00.000Z', 'h')").run();
}

describe('readMultiplierEvents', () => {
  it('off by default: no statement', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    expect(multiplierEnabled(withDb({ MULT_DB: proxy }))).toBe(false);
    expect(await readMultiplierEvents(withDb({ MULT_DB: proxy, MULTIPLIER_PILL: '0' }))).toBeNull();
    expect(await readMultiplierEvents(withDb({ MULTIPLIER_PILL: '1', MULT_DB: undefined }))).toBeNull();
    expect(counts.statements).toBe(0);
  });

  it("on: the registry's events with their stock, others dropped, one statement", async () => {
    await seedMult(2);
    await env.DB.prepare(
      "INSERT INTO mult_events (block, block_time, tx_hash, log_index, address, event, old, new, effective_at) VALUES (999, 1790000999, '0xff', 0, ?, 'UIMultiplierUpdated', '1', '2', 1790000999)"
    )
      .bind(OTHER)
      .run();
    const { proxy, counts } = budgetDb(env.DB);
    const r = await readMultiplierEvents(withDb({ MULT_DB: proxy, MULTIPLIER_PILL: '1' }));
    expect(r?.events?.map((e) => [e.token, e.underlying, e.kind])).toEqual([
      [SOXX, 'SOXX', 'instant'],
      [SOXX, 'SOXX', 'instant'],
    ]);
    expect([r?.lastBlock, r?.cursorTime]).toEqual([110000000, '2026-11-10T00:05:00.000Z']);
    expect(counts.statements).toBe(1);
  });

  it('a read over the cap colours nothing', async () => {
    await seedMult(MULT_READ_CAP + 1);
    const r = await readMultiplierEvents(withDb({ MULT_DB: env.DB, MULTIPLIER_PILL: '1' }));
    expect(r?.events).toBeNull();
    expect(r?.lastBlock).toBe(110000000);
  });

  it('a database without the tables is an empty read, not an error', async () => {
    expect(await readMultiplierEvents(withDb({ MULT_DB: env.DB, MULTIPLIER_PILL: '1' }))).toEqual({ events: null, lastBlock: null, cursorTime: null });
  });

  it('tables with no cursor (the reader never ran) are no events, not zero changes', async () => {
    await apply(env.DB, multSchema);
    expect(await readMultiplierEvents(withDb({ MULT_DB: env.DB, MULTIPLIER_PILL: '1' }))).toEqual({ events: null, lastBlock: null, cursorTime: null });
  });
});

describe('the deployed switches (launch 2026-11-26)', () => {
  it('wrangler.jsonc turns both on, each with its database bound', () => {
    const cfg = wranglerConfig as string;
    expect(cfg).toMatch(/"B20_PUBLIC":\s*"1"/);
    expect(cfg).toMatch(/"MULTIPLIER_PILL":\s*"1"/);
    expect(cfg).toMatch(/"binding":\s*"B20_DB",\s*"database_name":\s*"pegproof-b20"/);
    expect(cfg).toMatch(/"binding":\s*"MULT_DB",\s*"database_name":\s*"pegproof-multiplier"/);
  });
});
