import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { buildControlRecord, readControlRecord, type BurnCount } from '../src/control-record.js';
import { ROLE_REGISTRY, type ControlEvent, type ControlEventName } from '../src/control-events.js';
import { CONTROL_CURSOR_KEY, CONTROL_LIVE_KEY, CONTROL_READ_AT_KEY } from '../src/control-read.js';

const db = env.DB as D1Database;
const REDEMPTION = '0xa8553db0049fc6843c0d00d0efc08d31848e3c74';
const CONTRACT = '0x13643b89b19245201b29d556edde5cf18f749c08';
const IMPL = '0xb35490d6f9163de4f80d88dc75c3516eb64c5ae2';
const META = { cursor: 117_602_293, live: true, readAt: '2026-11-18T19:50:00.000Z' };

let n = 0;
function ev(event: ControlEventName, block: number, ts: string, extra: Partial<ControlEvent> = {}): ControlEvent {
  return { tx_hash: '0x' + (++n).toString(16).padStart(64, '0'), log_index: 0, block, ts, contract: ROLE_REGISTRY, event, role: null, account: null, sender: null, ...extra };
}
const acct = (i: number) => '0x' + i.toString(16).padStart(40, '0');

/** The registry's history as read on 2026-11-18, reduced to what the record counts. */
function history(): ControlEvent[] {
  const out: ControlEvent[] = [];
  // 247 blocks of 178 accounts: 246 in June (69 accounts blocked twice), one on 2 November.
  for (let i = 0; i < 177; i++) out.push(ev('Blocked', 43_543 + i, `2026-06-${String(8 + (i % 20)).padStart(2, '0')}T20:01:33.000Z`, { account: acct(i + 1) }));
  for (let i = 0; i < 69; i++) out.push(ev('Blocked', 300_000 + i, '2026-06-29T10:00:00.000Z', { account: acct(i + 1) }));
  out.push(ev('Blocked', 104_000_000, '2026-11-02T21:03:00.000Z', { account: acct(500) }));
  for (let i = 0; i < 3; i++) out.push(ev('Unblocked', 400_000 + i, '2026-06-30T12:00:00.000Z', { account: acct(i + 1) }));
  // The registry starts paused: an Unpaused with no Paused before it, then one pause of 69 seconds.
  out.push(ev('Unpaused', 610_644, '2026-06-30T16:57:20.000Z'));
  out.push(ev('Paused', 611_101, '2026-06-30T17:01:41.000Z'));
  out.push(ev('Unpaused', 611_243, '2026-06-30T17:02:50.000Z'));
  // The code was set twice to the same implementation.
  out.push(ev('Upgraded', 7_796, '2026-05-21T22:44:08.000Z', { account: IMPL }));
  out.push(ev('Upgraded', 657_134, '2026-07-01T00:38:56.000Z', { account: IMPL }));
  // 20 grants and 3 revokes; the last two grants on 10 November.
  for (let i = 0; i < 18; i++) out.push(ev('RoleGranted', 7_662 + i, '2026-05-21T22:16:00.000Z', { role: 'PAUSER_ROLE', account: acct(900 + i), sender: acct(999) }));
  for (let i = 0; i < 3; i++) out.push(ev('RoleRevoked', 8_692 + i, '2026-05-22T16:46:00.000Z', { role: 'PAUSER_ROLE', account: acct(900 + i), sender: acct(999) }));
  out.push(ev('RoleGranted', 111_198_217, '2026-11-10T21:32:00.000Z', { role: 'MINTER_ROLE', account: '0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8', sender: acct(999) }));
  out.push(ev('RoleGranted', 111_198_347, '2026-11-10T21:33:00.000Z', { role: 'BURNER_ROLE', account: '0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8', sender: acct(999) }));
  out.push(ev('RoleGranted', 95_361_240, '2026-10-22T19:40:00.000Z', { role: 'MINTER_ROLE', account: CONTRACT, sender: acct(999) }));
  return out.sort((a, b) => a.block - b.block);
}

const BURNS: BurnCount = {
  counted_on: '2026-11-18',
  counted_at: '2026-11-18T00:10:00.000Z',
  through_block: 117_605_342,
  rows: [
    { from_addr: REDEMPTION, n: 119_201, first_block: 144_211, last_block: 117_605_342 },
    { from_addr: CONTRACT, n: 6, first_block: 101_504_178, last_block: 104_166_448 },
    { from_addr: '0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8', n: 2, first_block: 117_033_203, last_block: 117_111_598 },
  ],
};
const OWN = new Set([REDEMPTION]);

describe('the record of use', () => {
  it('counts blocks by distinct account and says how many are still blocked', () => {
    const r = buildControlRecord(history(), BURNS, OWN, META);
    expect(r.blocked).toMatchObject({ events: 247, addresses: 178, unblocked: 3 });
    expect(r.blocked.still_blocked).toHaveLength(175);
    expect(r.blocked.still_blocked_count).toBe(175);
    expect(r.blocked.last).toMatchObject({ block: 104_000_000, time: '2026-11-02T21:03:00.000Z' });
    expect(r.blocked.days[0]).toMatchObject({ day: '2026-11-02', blocked: 1, unblocked: 0, more: 0 });
    expect(r.blocked.days.every((d) => d.txs.length <= 10)).toBe(true);
    expect(r.blocked.days.reduce((s, d) => s + d.blocked, 0)).toBe(247);
  });

  it('counts pauses, not unpauses, and pairs each with the unpause after it', () => {
    const r = buildControlRecord(history(), BURNS, OWN, META);
    expect(r.paused.count).toBe(1);
    expect(r.paused.uses[0]).toMatchObject({ paused: { block: 611_101 }, unpaused: { block: 611_243, time: '2026-06-30T17:02:50.000Z' } });
  });

  it('a code set twice to the same implementation was never replaced; a third to another was', () => {
    expect(buildControlRecord(history(), BURNS, OWN, META).code).toEqual({ changes: 0, implementation: IMPL, last_change: null });
    const more = [...history(), ev('Upgraded', 117_000_000, '2026-11-17T00:00:00.000Z', { account: acct(77) })];
    expect(buildControlRecord(more, BURNS, OWN, META).code).toMatchObject({ changes: 1, implementation: acct(77), last_change: { block: 117_000_000 } });
  });

  it('counts grants and revokes, newest first', () => {
    const r = buildControlRecord(history(), BURNS, OWN, META);
    expect(r.roles).toMatchObject({ granted: 21, revoked: 3 });
    expect(r.roles.changes[0]).toMatchObject({ role: 'BURNER_ROLE', account: '0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8', granted: true });
  });

  it("burns from Robinhood's own addresses and from any past minter or burner are its own", () => {
    const r = buildControlRecord(history(), BURNS, OWN, META);
    expect(r.burns).toMatchObject({ total: 119_209, from_own: 119_209, since_block: 144_211, through_block: 117_605_342, counted_on: '2026-11-18', counted_at: '2026-11-18T00:10:00.000Z', other_accounts: [] });
  });

  it('a burn from any other account is listed, never folded into the own count', () => {
    const odd = { ...BURNS, rows: [...BURNS.rows, { from_addr: '0x0000000000000000000000000000000000000abc', n: 1, first_block: 117_500_000, last_block: 117_500_000 }] };
    const r = buildControlRecord(history(), odd, OWN, META);
    expect(r.burns.total).toBe(119_210);
    expect(r.burns.from_own).toBe(119_209);
    expect(r.burns.other_accounts).toEqual([{ account: '0x0000000000000000000000000000000000000abc', count: 1, last_block: 117_500_000 }]);
  });

  it('a day counts transactions past the first ten, not logs', () => {
    const rows: ControlEvent[] = [];
    for (let t = 0; t < 11; t++) for (let l = 0; l < (t === 10 ? 5 : 1); l++) rows.push({ ...ev('Blocked', 1_000 + t, '2026-06-08T10:00:00.000Z', { account: acct(5_000 + t * 10 + l) }), tx_hash: '0x' + (0xf00 + t).toString(16).padStart(64, '0'), log_index: l });
    expect(buildControlRecord(rows, BURNS, OWN, META).blocked.days[0]).toMatchObject({ blocked: 15, more: 1 });
    expect(buildControlRecord(rows, BURNS, OWN, META).blocked.days[0]!.txs).toHaveLength(10);
  });

  it('lists are capped, counts stay exact', () => {
    const rows: ControlEvent[] = [];
    for (let i = 0; i < 600; i++) rows.push(ev('Blocked', 2_000 + i, `2026-0${1 + (i % 9)}-${String(1 + (i % 28)).padStart(2, '0')}T00:00:00.000Z`, { account: acct(10_000 + i) }));
    for (let i = 0; i < 80; i++) rows.push(ev('RoleGranted', 5_000 + i, '2026-05-21T22:16:00.000Z', { role: 'PAUSER_ROLE', account: acct(20_000 + i), sender: acct(999) }));
    const r = buildControlRecord(rows, BURNS, OWN, META);
    expect(r.blocked.still_blocked).toHaveLength(500);
    expect(r.blocked.still_blocked_count).toBe(600);
    expect(r.blocked.addresses).toBe(600);
    expect(r.blocked.days.length).toBeLessThanOrEqual(60);
    expect(r.roles.changes).toHaveLength(50);
    expect(r.roles.granted).toBe(80);
  });

  it('carries where it was read and whether it is complete', () => {
    const r = buildControlRecord(history(), BURNS, OWN, { ...META, live: false });
    expect(r).toMatchObject({ registry: ROLE_REGISTRY, since_block: 7_662, read_through_block: 117_602_293, read_at: META.readAt, complete: false });
  });
});

describe('reading the record from D1', () => {
  beforeEach(async () => {
    for (const stmt of (schema as string).split(';').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean)) await db.exec(stmt);
    for (const t of ['control_events', 'collector_meta', 'alerts_outbox', 'events', 'events_buckets', 'tokens']) await db.exec(`DELETE FROM ${t}`);
    await db.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses, redemption_addresses) VALUES (1, '0x03bc731ffb162cdd7b98d3c6542bfc291126075d', 'FLY', 18, 'treasury', '[]', ?)").bind(JSON.stringify([REDEMPTION])).run();
  });

  const setMeta = (key: string, value: string) => db.prepare('INSERT INTO collector_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();
  /** As the materializer does: the record's writes go into its final batch. */
  async function read(nowIso: string, cursorBlock = 117_602_293) {
    const { record, writes } = await readControlRecord(db, nowIso, cursorBlock);
    if (writes.length) await db.batch(writes);
    return record;
  }
  const burn = (id: number, block: number, from = REDEMPTION) =>
    db.prepare("INSERT INTO events (id, token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind) VALUES (?, 1, ?, '0x', ?, 0, ?, '0x0000000000000000000000000000000000000000', '1', 'burn')").bind(id, block, '0x' + id.toString(16).padStart(64, '0'), from).run();
  const alertCount = async () => (await db.prepare('SELECT COUNT(*) n FROM alerts_outbox').first<{ n: number }>())!.n;

  it('is null until the registry has been read', async () => {
    expect(await read('2026-11-18T20:00:00.000Z')).toBeNull();
    await setMeta(CONTROL_CURSOR_KEY, '117602293');
    expect(await read('2026-11-18T20:00:00.000Z')).toBeNull(); // a cursor without a read time is not a read
  });

  it('read_at is when the registry was last read, not when the record was built', async () => {
    await setMeta(CONTROL_CURSOR_KEY, '117602293');
    await setMeta(CONTROL_LIVE_KEY, '1');
    await setMeta(CONTROL_READ_AT_KEY, '2026-11-18T10:00:00.000Z');
    expect((await read('2026-11-18T20:00:00.000Z'))!.read_at).toBe('2026-11-18T10:00:00.000Z');
  });

  const live = async () => {
    await setMeta(CONTROL_CURSOR_KEY, '117602293');
    await setMeta(CONTROL_LIVE_KEY, '1');
    await setMeta(CONTROL_READ_AT_KEY, '2026-11-18T19:50:00.000Z');
  };
  const stored = async () => JSON.parse((await db.prepare("SELECT value FROM collector_meta WHERE key = 'control_burns'").first<{ value: string }>())!.value) as BurnCount;

  it('counts a new burn on the next pass, not the next day, and stamps every pass', async () => {
    await live();
    await burn(1, 144_211);
    const first = await read('2026-11-18T20:00:00.000Z');
    expect(first!.burns).toMatchObject({ total: 1, from_own: 1, counted_on: '2026-11-18', counted_at: '2026-11-18T20:00:00.000Z' });
    await burn(2, 117_602_000);
    const next = await read('2026-11-18T20:10:00.000Z', 117_602_900);
    expect(next!.burns).toMatchObject({ total: 2, from_own: 2, through_block: 117_602_900, counted_on: '2026-11-18', counted_at: '2026-11-18T20:10:00.000Z' });
    const quiet = await read('2026-11-18T20:20:00.000Z', 117_603_100);
    expect(quiet!.burns).toMatchObject({ total: 2, through_block: 117_603_100, counted_at: '2026-11-18T20:20:00.000Z' });
  });

  it('a burn written later with an older block is still counted, once', async () => {
    await live();
    await burn(1, 117_500_000);
    await read('2026-11-18T20:00:00.000Z');
    await burn(2, 100_000); // a backfill or a relay catch-up writes an older block after the count
    const r = await read('2026-11-18T20:10:00.000Z');
    expect(r!.burns).toMatchObject({ total: 2, since_block: 100_000 });
    expect((await read('2026-11-18T20:20:00.000Z'))!.burns.total).toBe(2);
  });

  it('the first pass of a UTC day recounts the whole ledger', async () => {
    await live();
    await burn(1, 117_500_000);
    await read('2026-11-18T20:00:00.000Z');
    // A stored count that drifted from the ledger: the same day adds to it, the next day replaces it.
    const drifted = { ...(await stored()), rows: [{ from_addr: REDEMPTION, n: 7, first_block: 1, last_block: 117_500_000 }] };
    await setMeta('control_burns', JSON.stringify(drifted));
    expect((await read('2026-11-18T20:10:00.000Z'))!.burns.total).toBe(7);
    const next = await read('2026-11-19T00:10:00.000Z', 117_700_000);
    expect(next!.burns).toMatchObject({ total: 1, since_block: 117_500_000, counted_on: '2026-11-19' });
  });

  it('a count stored before the ledger mark was kept is recounted', async () => {
    await live();
    await burn(1, 117_500_000);
    await burn(2, 117_500_001);
    await setMeta('control_burns', JSON.stringify({ counted_on: '2026-11-18', counted_at: '2026-11-18T00:10:00.000Z', through_block: 117_000_000, rows: [] }));
    expect((await read('2026-11-18T20:00:00.000Z'))!.burns.total).toBe(2);
  });

  it('an account outside its own first seen between two passes alerts once', async () => {
    await live();
    await burn(1, 117_500_000);
    await read('2026-11-18T20:00:00.000Z');
    expect(await alertCount()).toBe(0);
    await burn(2, 117_600_000, '0x0000000000000000000000000000000000000abc');
    await read('2026-11-18T20:10:00.000Z');
    expect(await alertCount()).toBe(1);
    await read('2026-11-18T20:20:00.000Z');
    expect(await alertCount()).toBe(1);
  });

  it('a burn from another account alerts once when first seen, and again only for a new account', async () => {
    await setMeta(CONTROL_CURSOR_KEY, '117602293');
    await setMeta(CONTROL_READ_AT_KEY, '2026-11-18T19:50:00.000Z');
    await burn(1, 117_500_000, '0x0000000000000000000000000000000000000abc');
    await read('2026-11-18T20:00:00.000Z');
    expect(await alertCount()).toBe(0); // not live yet: history
    await setMeta(CONTROL_LIVE_KEY, '1');
    await read('2026-11-19T00:10:00.000Z');
    expect(await alertCount()).toBe(1);
    await read('2026-11-20T00:10:00.000Z');
    expect(await alertCount()).toBe(1); // the same account does not ring every day
    await burn(2, 117_600_000, '0x0000000000000000000000000000000000000def');
    await read('2026-11-21T00:10:00.000Z');
    const a = (await db.prepare('SELECT severity, message FROM alerts_outbox ORDER BY id').all<{ severity: string; message: string }>()).results ?? [];
    expect(a).toHaveLength(2);
    expect(a[1]!.severity).toBe('review');
    expect(a[1]!.message).toContain('0x0000000000000000000000000000000000000def');
  });

  it('writes nothing itself: every write is handed back for the final batch', async () => {
    await setMeta(CONTROL_CURSOR_KEY, '117602293');
    await setMeta(CONTROL_LIVE_KEY, '1');
    await setMeta(CONTROL_READ_AT_KEY, '2026-11-18T19:50:00.000Z');
    await burn(1, 117_500_000, '0x0000000000000000000000000000000000000abc');
    const { writes } = await readControlRecord(db, '2026-11-18T20:00:00.000Z', 117_602_293);
    expect(writes.length).toBeGreaterThan(0);
    expect(await alertCount()).toBe(0);
    expect(await db.prepare("SELECT 1 FROM collector_meta WHERE key = 'control_burns'").first()).toBeNull();
  });
});
