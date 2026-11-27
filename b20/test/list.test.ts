import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import { syncList } from '../src/list.js';
import { fetchCoinbaseList } from '../src/coinbase.js';
import { AAVE_SYMBOLS, B20_START_BLOCK } from '../src/config.js';

const db = (env as { DB: D1Database }).DB;

// The 7 addresses in LlamaRisk's assessment (governance.aave.com/t/coinbase-b20-equities-on-base-assessments/25690).
const LLAMARISK: Record<string, string> = {
  AAPLc: '0xb200000000000000000000C2e324d24d7eEcd1fb',
  AMZNc: '0xb200000000000000000000d9192b6B456483C2E8',
  GOOGLc: '0xb2000000000000000000002D0BA3164cc74f58B7',
  METAc: '0xb2000000000000000000008bC8786B856E61707C',
  MSFTc: '0xB200000000000000000000Ab99cFa739E253872B',
  NVDAc: '0xB20000000000000000000078ee7ce2fE4908108C',
  TSLAc: '0xb2000000000000000000001e800a7f5189430cD0',
};

const row = (symbol: string, address: string, extra: Record<string, unknown> = {}) => ({
  contract_address: address,
  symbol,
  name: `${symbol} name`,
  decimals: 8,
  isin: 'US0000000000',
  multiplier: '1.000000000000000000',
  ...extra,
});

/** Coinbase's list as two pages; `failPage2` makes the second page answer HTTP 500. */
function fakeList(rows: unknown[], opts: { failPage2?: boolean; calls?: string[] } = {}): typeof fetch {
  return (async (url: RequestInfo | URL) => {
    const u = new URL(String(url));
    opts.calls?.push(u.toString());
    const half = Math.ceil(rows.length / 2);
    if (!u.searchParams.get('page_token')) return Response.json({ tokens: rows.slice(0, half), next_page_token: 'p2' });
    if (opts.failPage2) return new Response('oops', { status: 500 });
    return Response.json({ tokens: rows.slice(half) });
  }) as typeof fetch;
}

const ALL = [
  ...Object.entries(LLAMARISK).map(([s, a]) => row(s, a, { total_supply: '6720.40361951', first_mint_date: '2026-08-20' })),
  row('SPCXc', '0xb2000000000000000000007b9fCBD005511ACbD5', { total_supply: '444.1' }),
  row('NEVERc', '0xb200000000000000000000000000000000000001'),
];

describe('Coinbase list sync', () => {
  beforeAll(async () => {
    await applySchema(db);
  });

  it('fetches every page of the list', async () => {
    const calls: string[] = [];
    const listed = await fetchCoinbaseList(fakeList(ALL, { calls }));
    expect(listed).toHaveLength(ALL.length);
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]!).searchParams.get('page_size')).toBe('500');
    expect(listed.every((t) => t.address === t.address.toLowerCase())).toBe(true);
  });

  it('tracks listed tokens with a mint and flags the 8 Aave symbols', async () => {
    const r = await syncList(db, '2026-11-07T00:10:00.000Z', fakeList([row('AAPLc', LLAMARISK.AAPLc!, { total_supply: '1.5' }), row('NEVERc', '0xb200000000000000000000000000000000000001'), row('MSFTc', LLAMARISK.MSFTc!, { first_mint_date: '2026-09-01' })]));
    expect(r).toBe(true);
    const rows = (await db.prepare('SELECT symbol, aave, backfilled_to, backfill_target FROM b20_tokens ORDER BY symbol').all<any>()).results;
    expect(rows.map((x) => [x.symbol, x.aave])).toEqual([['AAPLc', 1], ['MSFTc', 1]]);
    // Tracked before the ingest has a cursor: the main ingest covers them, nothing to backfill.
    expect(rows.every((x) => x.backfilled_to === B20_START_BLOCK - 1 && x.backfill_target === B20_START_BLOCK - 1)).toBe(true);
  });

  it("the 7 Aave addresses match LlamaRisk's table", async () => {
    const listed = await fetchCoinbaseList(fakeList(ALL));
    for (const [symbol, address] of Object.entries(LLAMARISK)) {
      expect(listed.find((t) => t.symbol === symbol)?.address, symbol).toBe(address.toLowerCase());
    }
    expect(AAVE_SYMBOLS).toEqual(['AAPLc', 'AMZNc', 'GOOGLc', 'METAc', 'MSFTc', 'NVDAc', 'TSLAc', 'SPCXc']);
  });

  it('a token listed after the ingest started must be backfilled up to the cursor', async () => {
    await db.prepare("INSERT INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, ?, 52000000, 'x')").bind(B20_START_BLOCK).run();
    await syncList(db, '2026-11-08T00:10:00.000Z', fakeList([row('TSLAc', LLAMARISK.TSLAc!, { total_supply: '2' })]));
    const t = await db.prepare("SELECT backfilled_to, backfill_target FROM b20_tokens WHERE symbol = 'TSLAc'").first<any>();
    expect(t).toEqual({ backfilled_to: B20_START_BLOCK - 1, backfill_target: 52000000 });
  });

  it('a listed row without a valid contract address is never tracked', async () => {
    const r = await syncList(db, '2026-11-12T00:10:00.000Z', fakeList([row('AAPLc', LLAMARISK.AAPLc!, { total_supply: '1' }), row('BADc', 'not-an-address', { total_supply: '1' }), { symbol: 'NOADDRc', name: 'x', decimals: 8, total_supply: '1' }]));
    expect(r).toBe(true);
    const rows = (await db.prepare('SELECT address FROM b20_tokens').all<{ address: string }>()).results.map((x) => x.address);
    expect(rows).toEqual([LLAMARISK.AAPLc!.toLowerCase()]);
  });

  it('runs once per UTC day', async () => {
    const calls: string[] = [];
    await syncList(db, '2026-11-09T00:10:00.000Z', fakeList(ALL, { calls }));
    const again = await syncList(db, '2026-11-09T23:50:00.000Z', fakeList(ALL, { calls }));
    expect(calls).toHaveLength(2);
    expect(again).toBe(true);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM b20_tokens').first<{ n: number }>())?.n).toBe(8);
  });

  it('a failed or partial list fetch changes no token and counts a failure', async () => {
    await db.prepare('DELETE FROM b20_tokens').run();
    await db.prepare('DELETE FROM b20_list_check').run();
    await syncList(db, '2026-11-10T00:10:00.000Z', fakeList([row('AAPLc', LLAMARISK.AAPLc!, { total_supply: '1' })]));
    const before = (await db.prepare('SELECT * FROM b20_tokens').all()).results;
    const r = await syncList(db, '2026-11-11T00:10:00.000Z', fakeList(ALL, { failPage2: true }));
    expect(r).toBe(false);
    expect((await db.prepare('SELECT * FROM b20_tokens').all()).results).toEqual(before);
    const check = await db.prepare('SELECT consecutive_failures, last_check_day FROM b20_list_check WHERE id = 1').first<any>();
    expect(check.consecutive_failures).toBe(1);
    // A failed day is retried on the next tick.
    expect(check.last_check_day).toBe('2026-11-10');
  });
});
