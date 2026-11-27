import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import { OFF_LIST_PER_TICK, syncList, syncOffList } from '../src/list.js';
import { B20_START_BLOCK } from '../src/config.js';

const db = (env as { DB: D1Database }).DB;

const C = '0xe090ecbee12d4b6aee5e73ff60945f2545ef5c6f';
const Z = '0x000000000000000000000000000000000000beef';
const L = '0xb2000000000000000000001e800a7f5189430cd0';
const X = '0xb2000000000000000000009b870441031d4d8a41';
const Y = '0xb20000000000000000000186a08e781c38059eec';
const NOW = '2026-11-18T21:00:00.000Z';
const NEXT_DAY = '2026-11-19T00:10:00.000Z';

let logId = 0;
async function created(token: string, symbol: string, sender: string, block: number): Promise<void> {
  const args = JSON.stringify({ token, variant: '1', name: `${symbol} name`, symbol, decimals: '8', variantEventParams: '0x' });
  await db
    .prepare("INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, tx_from, tx_to, subject) VALUES (?, 0, ?, 0, '0xb20f000000000000000000000000000000000000', 'B20Created', ?, ?, '0x4ba3e29e254f25e94e61c4c9d67b37027331534d', 'factory')")
    .bind(block, `0x${(++logId).toString(16).padStart(64, '0')}`, args, sender)
    .run();
}

const row = (address: string) => db.prepare('SELECT symbol, backfilled_to, backfill_target, last_listed_at FROM b20_tokens WHERE address = ?').bind(address).first<Record<string, unknown>>();

function fakeList(rows: { contract_address: string; symbol: string }[]): typeof fetch {
  return (async () => Response.json({ tokens: rows.map((r) => ({ ...r, name: `${r.symbol} name`, decimals: 8, isin: null, multiplier: '1', total_supply: '1' })) })) as typeof fetch;
}

describe("Coinbase's tokens off its list", () => {
  beforeEach(async () => {
    await applySchema(db);
    for (const t of ['b20_tokens', 'b20_logs', 'b20_off_list', 'b20_list_check', 'b20_cursor']) await db.prepare(`DELETE FROM ${t}`).run();
    await db.prepare("INSERT INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, ?, 59000000, 'x')").bind(B20_START_BLOCK).run();
    await syncList(db, '2026-11-18T00:10:00.000Z', fakeList([{ contract_address: L, symbol: 'TSLAc' }]));
    await created(L, 'TSLAc', C, 49000000);
    await created(X, 'DKNGc', C, 51791139);
    await created(Y, 'NADT', Z, 52000000);
  });

  it("tracks a token created by a listed token's creator, from the start block", async () => {
    expect(await syncOffList(db, NOW)).toBe(1);
    expect(await row(X)).toEqual({ symbol: 'DKNGc', backfilled_to: B20_START_BLOCK - 1, backfill_target: 59000000, last_listed_at: '' });
    expect(await db.prepare('SELECT creator, created_block, found_at FROM b20_off_list WHERE address = ?').bind(X).first()).toEqual({ creator: C, created_block: 51791139, found_at: NOW });
  });

  it('ignores a token from any other creator', async () => {
    await syncOffList(db, NOW);
    expect(await row(Y)).toBeNull();
  });

  it('is idempotent', async () => {
    await syncOffList(db, NOW);
    expect(await syncOffList(db, NOW)).toBe(0);
    expect((await db.prepare('SELECT COUNT(*) n FROM b20_off_list').first<{ n: number }>())!.n).toBe(1);
  });

  it("an off-list token's creator does not widen the set of creators", async () => {
    const W = '0x000000000000000000000000000000000000cafe';
    const K = '0xb200000000000000000000000000000000000abc';
    await created(K, 'KKK', W, 52100000);
    await created('0xb200000000000000000000000000000000000def', 'DEF', W, 52200000);
    await db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at) VALUES (?, 'KKK', 'k', 8, '[]', 0, 0, ?, '')").bind(K, NOW).run();
    await db.prepare('INSERT INTO b20_off_list (address, creator, created_block, found_at) VALUES (?, ?, 52100000, ?)').bind(K, W, NOW).run();
    expect(await syncOffList(db, NOW)).toBe(1); // DKNGc only, not DEF
    expect(await row('0xb200000000000000000000000000000000000def')).toBeNull();
  });

  it('adds at most OFF_LIST_PER_TICK tokens per call, the rest on the next', async () => {
    for (let i = 0; i < OFF_LIST_PER_TICK + 10; i++) await created('0xb2' + (i + 4096).toString(16).padStart(38, '0'), `S${i}`, C, 53000000 + i);
    expect(await syncOffList(db, NOW)).toBe(OFF_LIST_PER_TICK);
    expect(await syncOffList(db, NOW)).toBe(11); // the 10 left plus DKNGc
  });

  it('a token that appears on the list leaves the off-list table', async () => {
    await syncOffList(db, NOW);
    await syncList(db, NEXT_DAY, fakeList([{ contract_address: L, symbol: 'TSLAc' }, { contract_address: X, symbol: 'DKNGc' }]));
    expect(await db.prepare('SELECT 1 FROM b20_off_list WHERE address = ?').bind(X).first()).toBeNull();
    expect((await row(X))!.last_listed_at).toBe(NEXT_DAY);
  });
});
