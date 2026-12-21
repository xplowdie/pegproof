import { env as rawEnv } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import { readAllMints, rebuildSummaries, runMinute } from '../src/tick.js';
import { syncKeys, loadStates } from '../src/store.js';
import { SOLANA_MINTS } from '../src/lists.gen.js';
import type { RawAccount } from '../src/core/types.js';
import { accountFor, rpcReply, testEnv } from './helpers/fake-rpc.js';

const db = (rawEnv as { DB: D1Database }).DB;
const env = testEnv(db);
const XSTOCK = SOLANA_MINTS.find((m) => m.issuer === 'xstocks')!.mint;
const ONDO = SOLANA_MINTS.find((m) => m.issuer === 'ondo')!.mint;
// Counts come from the list: the daily copy adds tokens, and lists.test.ts guards the list itself.
const listed = (issuer: string) => SOLANA_MINTS.filter((m) => m.issuer === issuer).length;

interface Fake {
  slot?: number;
  /** Replace the account served for a mint. */
  edit?: (mint: string, acc: RawAccount | null) => RawAccount | null;
  /** Answer 429 to these getMultipleAccounts calls (1-based, retries count). */
  refuseCalls?: number[];
}

function deps(f: Fake = {}) {
  let n = 0;
  const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body));
    if (req.method === 'getSignaturesForAddress') return rpcReply(req.id, []);
    if (req.method !== 'getMultipleAccounts') throw new Error(`unexpected ${req.method}`);
    n++;
    if (f.refuseCalls?.includes(n)) return new Response('slow down', { status: 429 });
    const value = (req.params[0] as string[]).map((mint, i) => (f.edit ? f.edit(mint, accountFor(mint, i)) : accountFor(mint, i)));
    return rpcReply(req.id, { context: { slot: f.slot ?? 1000 }, value });
  }) as typeof fetch;
  return { fetchFn, sleepFn: async () => {} };
}

const count = async (table: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const summary = async (issuer: string) => JSON.parse((await db.prepare('SELECT json FROM sol_summary WHERE issuer = ?').bind(issuer).first<{ json: string }>())!.json);

describe('the ten-minute read of every mint', () => {
  beforeAll(async () => {
    await applySchema(db);
  });

  it('the first read stores one state per listed mint, no changes, and two summaries', async () => {
    await readAllMints(env, deps(), '2026-12-01T18:00:00.000Z');
    expect(await count('sol_state')).toBe(SOLANA_MINTS.length);
    expect(await count('sol_supply')).toBe(SOLANA_MINTS.length);
    expect(await count('sol_changes')).toBe(0);
    expect(await count('sol_summary')).toBe(2);
    const x = await summary('xstocks');
    expect(x).toMatchObject({ issuer: 'xstocks', tokens: listed('xstocks'), slot: 1000, read_at: '2026-12-01T18:00:00.000Z', missing: [] });
    expect(x.keys.find((k: any) => k.power === 'delegate')).toMatchObject({ key: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq', tokens: listed('xstocks') });
    expect((await summary('ondo')).tokens).toBe(listed('ondo'));
  });

  it('a second read with one new delegate stores exactly one power change and rebuilds the summaries', async () => {
    await readAllMints(env, deps(), '2026-12-01T18:00:00.000Z');
    await readAllMints(env, deps({ slot: 1100, edit: (mint, acc: any) => {
      if (mint === XSTOCK) acc.data.parsed.info.extensions.find((e: any) => e.extension === 'permanentDelegate').state.delegate = 'NewDelegateKey';
      return acc;
    } }), '2026-12-01T18:10:00.000Z');
    const rows = (await db.prepare('SELECT mint, kind, field, old, new, slot, issuer FROM sol_changes').all()).results;
    expect(rows).toEqual([{ mint: XSTOCK, kind: 'power', field: 'permanent_delegate', old: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq', new: 'NewDelegateKey', slot: 1100, issuer: 'xstocks' }]);
    const x = await summary('xstocks');
    expect(x.read_at).toBe('2026-12-01T18:10:00.000Z');
    expect(x.keys.filter((k: any) => k.power === 'delegate').map((k: any) => k.tokens)).toEqual([listed('xstocks') - 1, 1]);
    expect(x.changes).toHaveLength(1);
  });

  it('rows stored before the pointer and auditor were read: no change, every row gains them, and a later move is one change', async () => {
    await readAllMints(env, deps(), '2026-12-01T18:00:00.000Z');
    await db.prepare("UPDATE sol_state SET powers_json = json_remove(powers_json, '$.metadata_pointer_authority', '$.metadata_pointer_address', '$.confidential_auditor')").run();
    await readAllMints(env, deps({ slot: 1100 }), '2026-12-01T18:10:00.000Z');
    expect(await count('sol_changes')).toBe(0);
    const upToDate = await db.prepare("SELECT COUNT(*) AS n FROM sol_state WHERE json_type(powers_json, '$.metadata_pointer_authority') IS NOT NULL AND json_type(powers_json, '$.metadata_pointer_address') IS NOT NULL AND json_type(powers_json, '$.confidential_auditor') IS NOT NULL").first<{ n: number }>();
    expect(upToDate!.n).toBe(SOLANA_MINTS.length);
    await readAllMints(env, deps({ slot: 1200, edit: (mint, acc: any) => {
      if (mint === XSTOCK) acc.data.parsed.info.extensions.find((e: any) => e.extension === 'metadataPointer').state.authority = 'NewPointerKey';
      return acc;
    } }), '2026-12-01T18:20:00.000Z');
    const rows = (await db.prepare('SELECT mint, kind, field, old, new, slot FROM sol_changes').all()).results;
    expect(rows).toEqual([{ mint: XSTOCK, kind: 'power', field: 'metadata_pointer_authority', old: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq', new: 'NewPointerKey', slot: 1200 }]);
  });

  it('a second read where one account is null stores one missing change and the summary lists it', async () => {
    await readAllMints(env, deps(), '2026-12-01T18:00:00.000Z');
    await readAllMints(env, deps({ edit: (mint, acc) => (mint === ONDO ? null : acc) }), '2026-12-01T18:10:00.000Z');
    const rows = (await db.prepare('SELECT mint, kind FROM sol_changes').all()).results;
    expect(rows).toEqual([{ mint: ONDO, kind: 'missing' }]);
    expect((await summary('ondo')).missing).toEqual([SOLANA_MINTS.find((m) => m.mint === ONDO)!.symbol]);
  });

  it('a 429 twice on the 11th chunk stores nothing and leaves the previous states', async () => {
    await readAllMints(env, deps(), '2026-12-01T18:00:00.000Z');
    // Call 11 is the 11th chunk, call 12 its one retry: both refused.
    await readAllMints(env, deps({ refuseCalls: [11, 12], edit: (mint, acc) => (mint === ONDO ? null : acc) }), '2026-12-01T18:10:00.000Z');
    expect(await count('sol_changes')).toBe(0);
    expect((await summary('xstocks')).read_at).toBe('2026-12-01T18:00:00.000Z');
    expect((await loadStates(db)).get(ONDO)?.program).toBe('token-2022');
  });

  it('multiplier rows do not push a key change off the summary, and count once per mint and slot', async () => {
    await readAllMints(env, deps(), '2026-12-01T18:00:00.000Z');
    const ins = db.prepare("INSERT INTO sol_changes (mint, symbol, issuer, kind, field, old, new, slot, seen_at) VALUES (?, 'X', 'xstocks', ?, ?, 'a', 'b', ?, '2026-12-01T18:05:00.000Z')");
    await db.batch([ins.bind(XSTOCK, 'power', 'permanent_delegate', 50)]);
    // 15 multiplier updates, each writing new_multiplier and new_multiplier_at: 30 rows.
    await db.batch(Array.from({ length: 30 }, (_, i) => ins.bind(`Mint${Math.floor(i / 2)}`, 'multiplier', i % 2 ? 'new_multiplier_at' : 'new_multiplier', 100 + Math.floor(i / 2))));
    await rebuildSummaries(db, '2026-12-01T18:06:00.000Z', ['xstocks']);
    const x = await summary('xstocks');
    expect(x.changes.map((c: any) => c.field)).toEqual(['permanent_delegate']);
    expect(x.multiplier_changes_24h).toBe(15);
  });

  it('an error in the key watch does not stop the state read; the minute still reports it', async () => {
    await readAllMints(env, deps(), '2026-12-01T18:00:00.000Z');
    const d = deps({ slot: 3000 });
    const failingWatch = { ...d, fetchFn: (async (u: any, i: any) => (JSON.parse(String(i.body)).method === 'getSignaturesForAddress' ? new Response('bad gateway', { status: 502 }) : d.fetchFn(u, i))) as typeof fetch };
    await expect(runMinute(env, failingWatch, new Date('2026-12-01T18:10:00Z'))).rejects.toThrow(/getSignaturesForAddress: HTTP 502/);
    expect((await summary('xstocks')).slot).toBe(3000);
  });

  it('a mint that answers null once but is there on the re-read is not recorded missing', async () => {
    await readAllMints(env, deps(), '2026-12-01T18:00:00.000Z');
    let firstCall = true;
    await readAllMints(env, deps({ edit: (mint, acc) => {
      if (mint === ONDO && firstCall) {
        firstCall = false;
        return null;
      }
      return acc;
    } }), '2026-12-01T18:10:00.000Z');
    expect(await count('sol_changes')).toBe(0);
  });

  it('runMinute reads all mints at minute 0 and 10, not at minute 3', async () => {
    let calls = 0;
    const perRead = Math.ceil(SOLANA_MINTS.length / 100); // getMultipleAccounts takes at most 100 keys
    const d = deps();
    const counting = { ...d, fetchFn: (async (u: any, i: any) => (JSON.parse(String(i.body)).method === 'getMultipleAccounts' && calls++, d.fetchFn(u, i))) as typeof fetch };
    await runMinute(env, counting, new Date('2026-12-01T18:03:00Z'));
    expect(calls).toBe(0);
    await runMinute(env, counting, new Date('2026-12-01T18:10:00Z'));
    expect(calls).toBe(perRead);
    await runMinute(env, counting, new Date('2026-12-01T19:00:00Z'));
    expect(calls).toBe(2 * perRead);
  });

  it('syncKeys: the first read with since_slot null, nothing new on the second, a later key from the previous read slot', async () => {
    await readAllMints(env, deps(), '2026-12-01T18:00:00.000Z');
    const keys = (await db.prepare('SELECT key, issuer, since_slot FROM sol_keys ORDER BY key').all<{ key: string; issuer: string; since_slot: number | null }>()).results;
    expect(keys.map((k) => k.key.slice(0, 4)).sort()).toEqual(['51QV', '5aMN', '7pt9', '9foM', 'JDq1']);
    expect(keys.every((k) => k.since_slot === null)).toBe(true);
    const states = [...(await loadStates(db)).values()];
    expect(await syncKeys(db, states, '2026-12-01T18:10:00.000Z', 1000)).toEqual([]);
    await readAllMints(env, deps({ slot: 1200, edit: (mint, acc: any) => {
      if (mint === ONDO) acc.data.parsed.info.freezeAuthority = 'NewFreezeKey';
      return acc;
    } }), '2026-12-01T18:10:00.000Z');
    const added = await db.prepare('SELECT issuer, powers, since_slot, last_signature FROM sol_keys WHERE key = ?').bind('NewFreezeKey').first();
    expect(added).toEqual({ issuer: 'ondo', powers: 'freeze', since_slot: 1000, last_signature: null });
  });
});
