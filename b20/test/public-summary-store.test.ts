import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import { storePublicSummary, USES_SQL } from '../src/public-summary-store.js';
import { PUBLIC_SUMMARY_READ_SQL, type B20PublicSummary, type PublicSummaryReadRow } from '../src/core/public-summary.js';
// @ts-ignore - vitest pool-workers handles ?raw imports (as collector/test does)
import ADMIN_COUNTS_SQL from '../scripts/admin-counts.sql?raw';

const db = (env as { DB: D1Database }).DB;
const T1 = '0xb200000000000000000000c2e324d24d7eecd1fb';
const TX = '0x' + 'c'.repeat(64);
const NOW = '2026-11-09T12:00:00.000Z';
const LATER = '2026-11-09T12:10:00.000Z';

const RESULTS: Record<string, unknown> = {
  supply: { status: 'match', minted: '5', burned: '0', net: '5', total_supply: '5', diff: '0', at_block: 300 },
  mint_path: { mints: 1, with_created: 1, without_created: [] },
  allowance: { callers: [], history: [] },
  roles: { token: { holders: { MINT_ROLE: ['0xd1ca4dacdf3231011d175351f1f02d15c7c5664c'] }, changes: [] }, supply_manager: { holders: {}, changes: [] } },
  multiplier: { current: '1', pending: null, updates: [{ block: 250, tx_hash: TX, kind: 'instant', old: '1', new: '2', effective_at: 1_790_000_000, announcement: null }] },
  admin: [],
};

function counting(d1: D1Database, counter: { reads: number; writes: number }): D1Database {
  const wrap = (st: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(st, {
      get(target, prop) {
        if (prop === 'bind') return (...a: unknown[]) => wrap((target as any).bind(...a), sql);
        if (prop === 'first' || prop === 'all' || prop === 'run' || prop === 'raw')
          return (...a: unknown[]) => (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql) ? counter.writes++ : counter.reads++, (target as any)[prop](...a));
        const v = (target as any)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  return new Proxy(d1, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
      if (prop === 'batch') return (stmts: D1PreparedStatement[]) => (counter.writes++, target.batch(stmts));
      const v = (target as any)[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

async function seed(): Promise<void> {
  await applySchema(db);
  await db.batch([
    db.prepare("INSERT INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, 100, 300, ?)").bind(NOW),
    db.prepare(
      `INSERT INTO b20_tokens (address, symbol, name, decimals, isin, aave, first_mint_date, listed_multiplier, listed_total_supply,
         paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at)
       VALUES (?, 'TSLAc', 'Tesla', 6, 'US88160R1014', 1, '2026-10-01', '1', '5', '[]', 300, 300, ?, ?)`
    ).bind(T1, NOW, NOW),
    ...Object.entries(RESULTS).map(([name, result]) =>
      db.prepare('INSERT INTO b20_checks (address, check_name, as_of_block, result, updated_at) VALUES (?, ?, 300, ?, ?)').bind(T1, name, JSON.stringify(result), NOW)
    ),
    db.prepare("INSERT INTO b20_state (address, block, block_time, total_supply, ui_multiplier, new_ui_multiplier, effective_at) VALUES (?, 290, 1790000000, '5', '1', '1', 0)").bind(T1),
    db.prepare("INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject) VALUES (250, 1789999000, ?, 3, ?, 'UIMultiplierUpdated', '{}', ?)").bind(TX, T1, T1),
    db.prepare("INSERT INTO b20_list_check (id, last_check_day, last_ok_at, consecutive_failures, tokens) VALUES (1, '2026-11-09', ?, 0, 48)").bind(NOW),
  ]);
}

const summary = async () => {
  const row = await db.prepare('SELECT json, list_day, built_at FROM b20_public_summary WHERE id = 1').first<{ json: string; list_day: string | null; built_at: string }>();
  return row ? { ...row, doc: JSON.parse(row.json) as B20PublicSummary } : null;
};

describe('storePublicSummary', () => {
  beforeEach(seed);

  it('writes the row when none exists', async () => {
    expect(await storePublicSummary(db, 0, NOW)).toBe(true);
    const s = await summary();
    expect(s?.list_day).toBe('2026-11-09');
    expect(s?.doc.tokens.map((t) => [t.symbol, t.total_supply, t.checks_as_of_block])).toEqual([['TSLAc', '5', 300]]);
    expect(s?.doc.tokens[0].multiplier?.updates[0]).toMatchObject({ log_index: 3, block_time: 1_789_999_000 });
  });

  it('the stored allowance reads reach the summary, max_allowance as max', async () => {
    await db.prepare("INSERT INTO b20_allowance_state (token, caller, block, block_time, available, max_allowance) VALUES (?, '0x06fb2c28169d9f82d32339bc652b66558fababa8', 400, 1795870000, '900', '1000')").bind(T1).run();
    await storePublicSummary(db, 0, NOW);
    expect((await summary())?.doc.tokens[0]!.allowance_now).toEqual([{ caller: '0x06fb2c28169d9f82d32339bc652b66558fababa8', available: '900', max: '1000', block: 400, block_time: 1_795_870_000 }]);
  });

  it('a changed allowance read rebuilds the summary with no check run', async () => {
    expect(await storePublicSummary(db, 0, NOW)).toBe(true);
    // Nothing new: the checks-only rule keeps the row.
    expect(await storePublicSummary(db, 0, LATER)).toBe(false);
    expect(await storePublicSummary(db, 0, LATER, true)).toBe(true);
    expect((await summary())?.built_at).toBe(LATER);
  });

  it('an off-list take reaches the summary, and a new one triggers a rebuild', async () => {
    const OFF = '0xb2000000000000000000009b870441031d4d8a41';
    const take = (tx: string) =>
      db.prepare("INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject) VALUES (52217012, 1791223371, ?, 1, ?, 'Seized', ?, ?)").bind(tx, OFF, JSON.stringify({ caller: '0x38467be00970af18076fd08f6b4cf38ba91572b1', from: '0x3f81c5d9378eaeb5051ea0d6cace7e146daef098', to: '0x38467be00970af18076fd08f6b4cf38ba91572b1', amount: '1290264' }), OFF);
    await db.batch([
      // The seizing key is an admin of a listed token, as Coinbase's is.
      db.prepare("INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject) VALUES (100, 1789000000, ?, 0, ?, 'RoleGranted', ?, ?)").bind('0x' + '9'.repeat(64), T1, JSON.stringify({ role: '0x' + '00'.repeat(32), account: '0x38467be00970af18076fd08f6b4cf38ba91572b1', sender: '0x38467be00970af18076fd08f6b4cf38ba91572b1' }), T1),
      db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at) VALUES (?, 'DKNGc', 'DraftKings Inc.', 8, '[]', 300, 300, ?, '')").bind(OFF, NOW),
      db.prepare("INSERT INTO b20_off_list (address, creator, created_block, found_at) VALUES (?, '0xe090ecbee12d4b6aee5e73ff60945f2545ef5c6f', 51791139, ?)").bind(OFF, NOW),
      take('0x' + '1'.repeat(64)),
    ]);
    await storePublicSummary(db, 0, NOW);
    let s = await summary();
    expect(s?.doc.tokens.map((t) => t.symbol)).toEqual(['TSLAc']);
    expect(s?.doc.off_list_takes.map((t) => [t.symbol, t.event, t.amount])).toEqual([['DKNGc', 'Seized', '1290264']]);
    await take('0x' + '2'.repeat(64)).run();
    expect(await storePublicSummary(db, 0, LATER)).toBe(true);
    s = await summary();
    expect(s?.doc.off_list_takes).toHaveLength(2);
  });

  it("a take by a key with no admin or seize role on a listed token is not Coinbase's, and stays out", async () => {
    const OFF = '0xb2000000000000000000009b870441031d4d8a41';
    await db.batch([
      db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at) VALUES (?, 'ODD', 'odd', 8, '[]', 300, 300, ?, '')").bind(OFF, NOW),
      db.prepare("INSERT INTO b20_off_list (address, creator, created_block, found_at) VALUES (?, '0xe090ecbee12d4b6aee5e73ff60945f2545ef5c6f', 51791139, ?)").bind(OFF, NOW),
      db.prepare("INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject) VALUES (52217012, 1791223371, ?, 1, ?, 'Seized', ?, ?)").bind('0x' + '3'.repeat(64), OFF, JSON.stringify({ caller: '0x000000000000000000000000000000000000dead', from: '0x3f81c5d9378eaeb5051ea0d6cace7e146daef098', to: '0x000000000000000000000000000000000000dead', amount: '1' }), OFF),
    ]);
    await storePublicSummary(db, 0, NOW);
    expect((await summary())?.doc.off_list_takes).toEqual([]);
    expect((await summary())?.doc.takes).toEqual([]);
    // And a quiet tick after it does not rebuild for it.
    const counter = { reads: 0, writes: 0 };
    expect(await storePublicSummary(counting(db, counter), 0, LATER)).toBe(false);
  });

  const ADMIN = '0x38467be00970af18076fd08f6b4cf38ba91572b1';
  const HOLDER = '0x3f81c5d9378eaeb5051ea0d6cace7e146daef098';
  const DKNG = '0xb2000000000000000000009b870441031d4d8a41';
  const seized = (address: string, tx: string, caller = ADMIN, block = 52217012) =>
    db.prepare("INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject) VALUES (?, 1791223371, ?, 1, ?, 'Seized', ?, ?)").bind(block, tx, address, JSON.stringify({ caller, from: HOLDER, to: caller, amount: '1290264' }), address);
  const offListDkng = () => [
    db.prepare("INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject) VALUES (100, 1789000000, ?, 0, ?, 'RoleGranted', ?, ?)").bind('0x' + '9'.repeat(64), T1, JSON.stringify({ role: '0x' + '00'.repeat(32), account: ADMIN, sender: ADMIN }), T1),
    db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at) VALUES (?, 'DKNGc', 'DraftKings Inc.', 8, '[]', 300, 300, ?, '')").bind(DKNG, NOW),
    db.prepare("INSERT INTO b20_off_list (address, creator, created_block, found_at) VALUES (?, '0xe090ecbee12d4b6aee5e73ff60945f2545ef5c6f', 51791139, ?)").bind(DKNG, NOW),
  ];

  it('takes carries every take on a token Coinbase made, listed or not, and says which', async () => {
    await db.batch([...offListDkng(), seized(DKNG, '0x' + '1'.repeat(64)), seized(T1, '0x' + '2'.repeat(64), '0x00000000000000000000000000000000000000aa', 52217100)]);
    await storePublicSummary(db, 0, NOW);
    const doc = (await summary())!.doc;
    expect(doc.takes.map((t) => [t.symbol, t.listed, t.from])).toEqual([
      ['DKNGc', false, HOLDER],
      ['TSLAc', true, HOLDER], // on a listed token the contract itself checks the seize role: no caller rule
    ]);
    expect(doc.off_list_takes.map((t) => t.symbol)).toEqual(['DKNGc']);
  });

  it("a take stays in takes once its token is listed", async () => {
    await db.batch([...offListDkng(), seized(DKNG, '0x' + '1'.repeat(64))]);
    await storePublicSummary(db, 0, NOW);
    // What syncList does when the list names the token: off b20_off_list, on a new list day.
    await db.batch([
      db.prepare('DELETE FROM b20_off_list WHERE address = ?').bind(DKNG),
      db.prepare("UPDATE b20_list_check SET last_check_day = '2026-11-10' WHERE id = 1"),
    ]);
    expect(await storePublicSummary(db, 0, '2026-11-10T00:10:00.000Z')).toBe(true);
    const doc = (await summary())!.doc;
    expect(doc.takes.map((t) => [t.symbol, t.listed])).toEqual([['DKNGc', true]]);
    expect(doc.off_list_takes).toEqual([]);
  });

  it('a new take on a listed token triggers a rebuild', async () => {
    await storePublicSummary(db, 0, NOW);
    await seized(T1, '0x' + '4'.repeat(64)).run();
    expect(await storePublicSummary(db, 0, LATER)).toBe(true);
    expect((await summary())!.doc.takes.map((t) => t.symbol)).toEqual(['TSLAc']);
  });

  it('a role grant on a listed token reaches uses, and a new control log rebuilds with no check run', async () => {
    const PAUSE_ROLE = '0x139c2898040ef16910dc9f44dc697df79363da767d8bc92f2e310312b816e46d';
    const control = (tx: string, event: string) =>
      db
        .prepare('INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject, tx_from) VALUES (260, 1790000500, ?, 0, ?, ?, ?, ?, ?)')
        .bind(tx, T1, event, JSON.stringify({ role: PAUSE_ROLE, account: '0x2fb501c548aa3fe46811855c69be64ce72aebcdd', sender: '0x38467be00970af18076fd08f6b4cf38ba91572b1' }), T1, '0x38467be00970af18076fd08f6b4cf38ba91572b1');
    await control('0x' + '5'.repeat(64), 'RoleGranted').run();
    expect(await storePublicSummary(db, 0, NOW)).toBe(true);
    const first = await summary();
    expect(first?.doc.uses?.map((u) => [u.kind, u.tokens])).toEqual([['role_granted', ['TSLAc']]]);
    const last = await db.prepare("SELECT MAX(id) AS id FROM b20_logs WHERE event = 'RoleGranted'").first<{ id: number }>();
    expect(first?.doc.uses_through_id).toBe(last!.id);
    expect(await storePublicSummary(db, 0, LATER)).toBe(false);
    await control('0x' + '6'.repeat(64), 'RoleRevoked').run();
    expect(await storePublicSummary(db, 0, LATER)).toBe(true);
    expect((await summary())?.doc.uses?.map((u) => u.kind)).toEqual(['role_granted', 'role_revoked']);
  });

  it("an off-list token's control log neither enters uses nor rebuilds the summary", async () => {
    const OFF = '0xb2000000000000000000009b870441031d4d8a41';
    await db.batch([
      db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at) VALUES (?, 'tDUMMY2', 'test', 8, '[]', 300, 300, ?, '')").bind(OFF, NOW),
      db.prepare("INSERT INTO b20_off_list (address, creator, created_block, found_at) VALUES (?, '0xe090ecbee12d4b6aee5e73ff60945f2545ef5c6f', 51791139, ?)").bind(OFF, NOW),
    ]);
    expect(await storePublicSummary(db, 0, NOW)).toBe(true);
    await db
      .prepare("INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject) VALUES (270, 1790000600, ?, 0, ?, 'RoleGranted', '{}', ?)")
      .bind('0x' + '7'.repeat(64), OFF, OFF)
      .run();
    expect(await storePublicSummary(db, 0, LATER)).toBe(false);
    expect((await summary())?.doc.uses).toEqual([]);
  });

  const grant = (tx: string) =>
    db
      .prepare("INSERT INTO b20_logs (block, block_time, tx_hash, log_index, address, event, args, subject, tx_from) VALUES (260, 1790000500, ?, 0, ?, 'RoleGranted', ?, ?, ?)")
      .bind(tx, T1, JSON.stringify({ role: '0x139c2898040ef16910dc9f44dc697df79363da767d8bc92f2e310312b816e46d', account: '0x2fb501c548aa3fe46811855c69be64ce72aebcdd', sender: ADMIN }), T1, ADMIN);
  const spying = (sqls: string[]): D1Database =>
    new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') return (sql: string) => (sqls.push(sql), target.prepare(sql));
        const v = (target as any)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

  it('a rebuild with no new control log on the same list day keeps the stored uses without reading the control logs', async () => {
    await grant('0x' + '5'.repeat(64)).run();
    expect(await storePublicSummary(db, 0, NOW)).toBe(true);
    const sqls: string[] = [];
    // Checks ran: a rebuild, but nothing the record reads has changed.
    expect(await storePublicSummary(spying(sqls), 2, LATER)).toBe(true);
    expect(sqls).not.toContain(USES_SQL);
    expect((await summary())?.doc.uses?.map((u) => u.kind)).toEqual(['role_granted']);
    // A new control log is read again.
    await grant('0x' + '6'.repeat(64)).run();
    const again: string[] = [];
    expect(await storePublicSummary(spying(again), 0, LATER)).toBe(true);
    expect(again).toContain(USES_SQL);
  });

  it('records what the summary was built from, and the tick check reads those, not the JSON', async () => {
    await grant('0x' + '5'.repeat(64)).run();
    await storePublicSummary(db, 0, NOW);
    const inputs = await db.prepare('SELECT takes, control_id, list_day FROM b20_public_summary_inputs WHERE id = 1').first<{ takes: number; control_id: number; list_day: string }>();
    const last = await db.prepare("SELECT MAX(id) AS id FROM b20_logs WHERE event = 'RoleGranted'").first<{ id: number }>();
    expect(inputs).toEqual({ takes: 0, control_id: last!.id, list_day: '2026-11-09' });
    const sqls: string[] = [];
    expect(await storePublicSummary(spying(sqls), 0, LATER)).toBe(false);
    expect(sqls).toHaveLength(1);
    // No parse of the summary's own JSON column (the takes rule reads each log's args, a different column).
    expect(sqls[0]).not.toMatch(/json_(extract|array_length)\(json\b/);
  });

  it('skips when nothing was checked and the list day is unchanged: one read, no write', async () => {
    await storePublicSummary(db, 0, NOW);
    const counter = { reads: 0, writes: 0 };
    expect(await storePublicSummary(counting(db, counter), 0, LATER)).toBe(false);
    expect(counter).toEqual({ reads: 1, writes: 0 });
    expect((await summary())?.built_at).toBe(NOW);
  });

  it('rebuilds when checks ran', async () => {
    await storePublicSummary(db, 0, NOW);
    expect(await storePublicSummary(db, 2, LATER)).toBe(true);
    expect((await summary())?.built_at).toBe(LATER);
  });

  it("rebuilds when the list check's day changed", async () => {
    await storePublicSummary(db, 0, NOW);
    await db.prepare("UPDATE b20_list_check SET last_check_day = '2026-11-10' WHERE id = 1").run();
    expect(await storePublicSummary(db, 0, LATER)).toBe(true);
    expect((await summary())?.list_day).toBe('2026-11-10');
  });

  it('the read query returns the cursor even with no summary row', async () => {
    const row = await db.prepare(PUBLIC_SUMMARY_READ_SQL).first<PublicSummaryReadRow>();
    expect(row).toEqual({ json: null, last_block: 300, cursor_updated_at: NOW });
  });

  it("reads the admin check's event count, never its body: 173 bodies of ~290 KB passed D1's 50 MB response limit", async () => {
    const body = [{ event: 'ADMIN-BODY', i: 0 }, { event: 'ADMIN-BODY', i: 1 }, { event: 'ADMIN-BODY', i: 2 }];
    await db.prepare("UPDATE b20_checks SET result = ? WHERE check_name = 'admin'").bind(JSON.stringify(body)).run();
    // Every row any read returns, as text.
    const returned: string[] = [];
    const capturing = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare')
          return (sql: string) => {
            const wrap = (st: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(st, {
                get(t, p) {
                  if (p === 'bind') return (...a: unknown[]) => wrap((t as any).bind(...a));
                  if (p === 'all') return async () => { const r = await t.all(); returned.push(JSON.stringify(r.results)); return r; };
                  if (p === 'first') return async (...a: unknown[]) => { const r = await (t as any).first(...a); returned.push(JSON.stringify(r)); return r; };
                  const v = (t as any)[p];
                  return typeof v === 'function' ? v.bind(t) : v;
                },
              });
            return wrap(target.prepare(sql));
          };
        const v = (target as any)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    expect(await storePublicSummary(capturing, 1, NOW)).toBe(true);
    expect(returned.join('\n')).not.toContain('ADMIN-BODY');
    expect((await summary())?.doc.tokens[0].admin_events).toBe(3);
  });

  it('scripts/admin-counts.sql turns a stored list into its count, leaves a count as it is, and the summary reads it', async () => {
    const list = JSON.stringify([{ event: 'A' }, { event: 'B' }, { event: 'C' }, { event: 'D' }]);
    await db.prepare("UPDATE b20_checks SET result = ? WHERE check_name = 'admin'").bind(list).run();
    const T2 = '0xb200000000000000000000c2e324d24d7eecd1fc';
    await db.prepare("INSERT INTO b20_checks (address, check_name, as_of_block, result, updated_at) VALUES (?, 'admin', 300, '{\"events\":9}', ?)").bind(T2, NOW).run();
    await db.exec(ADMIN_COUNTS_SQL.replace(/^--.*$/gm, '').replace(/\s+/g, ' ').trim());
    const rows = (await db.prepare("SELECT address, result FROM b20_checks WHERE check_name = 'admin' ORDER BY address").all<{ address: string; result: string }>()).results;
    expect(rows.map((r) => JSON.parse(r.result))).toEqual([{ events: 4 }, { events: 9 }]);
    expect(await storePublicSummary(db, 1, NOW)).toBe(true);
    expect((await summary())?.doc.tokens[0].admin_events).toBe(4);
  });

  it('reads the admin count as the checks store it now, {"events": N}', async () => {
    await db.prepare("UPDATE b20_checks SET result = '{\"events\":7}' WHERE check_name = 'admin'").run();
    expect(await storePublicSummary(db, 1, NOW)).toBe(true);
    expect((await summary())?.doc.tokens[0].admin_events).toBe(7);
  });
});
