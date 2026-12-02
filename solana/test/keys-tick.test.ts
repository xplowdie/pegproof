import { env as rawEnv } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import { readAllMints, watchKeys, MAX_TX_PER_MINUTE } from '../src/tick.js';
import { NOTABLE_SQL } from '../src/store.js';
import { classifyTx } from '../src/core/classify.js';
import { SOLANA_MINTS } from '../src/lists.gen.js';
import type { RawTx } from '../src/core/types.js';
import { accountFor, rpcReply, testEnv } from './helpers/fake-rpc.js';
import mint from './fixtures/tx-mint.json' with { type: 'json' };
import burnOther from './fixtures/tx-burn_from_other.json' with { type: 'json' };
import reference from './fixtures/tx-reference.json' with { type: 'json' };
import setAuth from './fixtures/tx-set_authority.json' with { type: 'json' };
import freeze from './fixtures/tx-freeze.json' with { type: 'json' };

const db = (rawEnv as { DB: D1Database }).DB;
const env = testEnv(db);
const LISTED = new Set(SOLANA_MINTS.map((m) => m.mint));
const K7PT9 = '7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj';
const KJDQ1 = 'JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs';
const K9FOM = '9foMHsSDq7nMg4WPusSz9eY7tyxyukqborA8GyU5cUxD';
const K51QV = '51QVCuHfL1FeNjd8BDeffCKhCcAYoULnVB3yjNhShiuK';
const NOW = '2026-12-01T18:01:00.000Z';

interface Sig { key: string; signature: string; slot: number; tx: RawTx | null; err?: unknown }

/** A fake RPC over a list of (key, signature, slot, transaction), newest first per key. */
function chain(sigs: Sig[]) {
  const calls: string[] = [];
  const fetchFn = (async (_u: RequestInfo | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body));
    calls.push(req.method);
    const reply = (result: unknown) => rpcReply(req.id, result);
    if (req.method === 'getSignaturesForAddress') {
      const [key, opts] = req.params as [string, { limit: number; until?: string; before?: string }];
      let mine = sigs.filter((s) => s.key === key).sort((a, b) => b.slot - a.slot);
      if (opts.before) mine = mine.slice(mine.findIndex((s) => s.signature === opts.before) + 1);
      if (opts.until) {
        const i = mine.findIndex((s) => s.signature === opts.until);
        if (i >= 0) mine = mine.slice(0, i);
      }
      return reply(mine.slice(0, opts.limit).map((s) => ({ signature: s.signature, slot: s.slot, blockTime: s.slot, err: s.err ?? null })));
    }
    if (req.method === 'getTransaction') return reply(sigs.find((s) => s.signature === req.params[0])?.tx ?? null);
    if (req.method === 'getMultipleAccounts') {
      return reply({ context: { slot: 1000 }, value: (req.params[0] as string[]).map(accountFor) });
    }
    throw new Error(`unexpected ${req.method}`);
  }) as typeof fetch;
  return { deps: { fetchFn, sleepFn: async () => {} }, calls };
}

const tx = (f: unknown, slot?: number) => {
  const t = structuredClone(f) as RawTx;
  if (slot !== undefined) t.slot = slot;
  return t;
};
const key = (k: string, issuer: string, last: string | null, since: number | null) =>
  db.prepare("INSERT INTO sol_keys (key, issuer, powers, last_signature, since_slot, first_seen_at, updated_at) VALUES (?, ?, 'mint', ?, ?, ?, ?)").bind(k, issuer, last, since, NOW, NOW).run();
const cursor = async (k: string) => (await db.prepare('SELECT last_signature FROM sol_keys WHERE key = ?').bind(k).first<{ last_signature: string | null }>())?.last_signature;
const uses = async (k?: string) => (await db.prepare(`SELECT signature, kind, failed, slot FROM sol_uses ${k ? 'WHERE key = ?' : ''} ORDER BY slot, ix`).bind(...(k ? [k] : [])).all<{ signature: string; kind: string; failed: number; slot: number }>()).results;

describe('watching the keys every minute', () => {
  beforeAll(async () => {
    await applySchema(db);
  });

  it('on the first run a key starts at its newest signature and stores no use', async () => {
    await key(K7PT9, 'xstocks', null, null);
    const { deps } = chain([
      { key: K7PT9, signature: 'old', slot: 1, tx: tx(mint) },
      { key: K7PT9, signature: 'new', slot: 2, tx: tx(mint) },
    ]);
    expect(await watchKeys(env, deps, NOW)).toBe(0);
    expect(await cursor(K7PT9)).toBe('new');
    expect(await uses()).toEqual([]);
  });

  it('three new signatures (mint, reference, burn) store their uses and move the cursor to the newest', async () => {
    await key(K9FOM, 'ondo', 's0', null);
    const sigs: Sig[] = [
      { key: K9FOM, signature: 's0', slot: 10, tx: null },
      { key: K9FOM, signature: 's1', slot: 11, tx: tx(burnOther, 11) },
      { key: K9FOM, signature: 's2', slot: 12, tx: tx(reference, 12) },
      { key: K9FOM, signature: 's3', slot: 13, tx: tx(burnOther, 13) },
    ];
    const expected = classifyTx(tx(burnOther), 'x', K9FOM, LISTED).length * 2;
    expect(await watchKeys(env, chain(sigs).deps, NOW)).toBe(expected);
    expect(await cursor(K9FOM)).toBe('s3');
    expect((await uses(K9FOM)).map((u) => u.signature)).toEqual(['s1', 's1', 's3', 's3']);
  });

  it('55 new signatures store 40 this minute and the other 15 the next, none skipped', async () => {
    await key(K9FOM, 'ondo', 's0', null);
    const sigs: Sig[] = [{ key: K9FOM, signature: 's0', slot: 100, tx: null }];
    for (let i = 1; i <= 55; i++) sigs.push({ key: K9FOM, signature: `b${i}`, slot: 100 + i, tx: tx(reference, 100 + i) });
    const c = chain(sigs);
    await watchKeys(env, c.deps, NOW);
    expect(MAX_TX_PER_MINUTE).toBe(40);
    expect(await cursor(K9FOM)).toBe('b40');
    expect(c.calls.filter((m) => m === 'getTransaction')).toHaveLength(40);
    const c2 = chain(sigs);
    await watchKeys(env, c2.deps, NOW);
    expect(await cursor(K9FOM)).toBe('b55');
    expect(c2.calls.filter((m) => m === 'getTransaction')).toHaveLength(15);
  });

  it('a set_authority by JDq1 to a new key is a use this minute; the new key is added from that slot and read from there next minute', async () => {
    await key(KJDQ1, 'xstocks', 'j0', null);
    const SLOT = setAuth.slot;
    const sigs: Sig[] = [
      { key: KJDQ1, signature: 'j0', slot: SLOT - 5, tx: null },
      { key: KJDQ1, signature: 'j1', slot: SLOT, tx: tx(setAuth) },
      { key: K7PT9, signature: 'm-before', slot: SLOT - 1, tx: tx(mint, SLOT - 1) },
      { key: K7PT9, signature: 'm-after', slot: SLOT + 1, tx: tx(mint, SLOT + 1) },
    ];
    await watchKeys(env, chain(sigs).deps, NOW);
    expect((await uses(KJDQ1)).map((u) => u.kind)).toEqual(['set_authority', 'set_authority', 'set_authority', 'set_authority']);
    expect(await db.prepare('SELECT issuer, powers, since_slot, last_signature FROM sol_keys WHERE key = ?').bind(K7PT9).first()).toEqual({ issuer: 'xstocks', powers: 'mint', since_slot: SLOT, last_signature: null });
    await watchKeys(env, chain(sigs).deps, NOW);
    expect([...new Set((await uses(K7PT9)).map((u) => u.signature))]).toEqual(['m-after']);
    expect(await cursor(K7PT9)).toBe('m-after');
  });

  it('a key added by a state change is read from since_slot, not from its newest signature', async () => {
    await key(K7PT9, 'xstocks', null, 500);
    const sigs: Sig[] = [
      { key: K7PT9, signature: 'x1', slot: 400, tx: tx(mint, 400) },
      { key: K7PT9, signature: 'x2', slot: 600, tx: tx(mint, 600) },
    ];
    await watchKeys(env, chain(sigs).deps, NOW);
    expect([...new Set((await uses(K7PT9)).map((u) => u.signature))]).toEqual(['x2']);
  });

  it('a failed transaction is stored with failed 1 and left out of the summary groups', async () => {
    await key(K51QV, 'ondo', 'f0', null);
    const t = tx(freeze);
    t.meta!.err = { InstructionError: [3, { Custom: 1 }] };
    t.blockTime = Math.floor(Date.parse(NOW) / 1000) - 60;
    await watchKeys(env, chain([{ key: K51QV, signature: 'f0', slot: 1, tx: null }, { key: K51QV, signature: 'f1', slot: 2, tx: t, err: t.meta!.err }]).deps, NOW);
    expect((await uses(K51QV)).map((u) => u.failed)).toEqual([1]);
    const s = JSON.parse((await db.prepare("SELECT json FROM sol_summary WHERE issuer = 'ondo'").first<{ json: string }>())!.json);
    expect(s.use_groups).toEqual([]);
  });

  it('a signature the provider will not serve (a JSON-RPC error) is recorded as unreadable and passed', async () => {
    await key(K9FOM, 'ondo', 'u0', null);
    const base = chain([{ key: K9FOM, signature: 'u0', slot: 1, tx: null }, { key: K9FOM, signature: 'u1', slot: 2, tx: null }, { key: K9FOM, signature: 'u2', slot: 3, tx: tx(reference, 3) }]);
    const deps = { ...base.deps, fetchFn: (async (u: any, i: any) => {
      const req = JSON.parse(String(i.body));
      if (req.method === 'getTransaction' && req.params[0] === 'u1') return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32015, message: 'Transaction version (1) is not supported' } }));
      return base.deps.fetchFn(u, i);
    }) as typeof fetch };
    await watchKeys(env, deps, NOW);
    expect(await cursor(K9FOM)).toBe('u2');
    const rows = (await db.prepare('SELECT signature, kind, detail FROM sol_uses').all<{ signature: string; kind: string; detail: string }>()).results;
    expect(rows).toEqual([{ signature: 'u1', kind: 'other', detail: expect.stringMatching(/^unreadable: getTransaction: Transaction version/) }]);
  });

  it('a signature not served for 10 minutes is recorded as unreadable and passed; before that the key waits', async () => {
    await key(K9FOM, 'ondo', 'n0', null);
    const sigs: Sig[] = [{ key: K9FOM, signature: 'n0', slot: 1, tx: null }, { key: K9FOM, signature: 'n1', slot: 2, tx: null }];
    for (let i = 0; i < 9; i++) await watchKeys(env, chain(sigs).deps, NOW);
    expect(await cursor(K9FOM)).toBe('n0');
    await watchKeys(env, chain(sigs).deps, NOW);
    expect(await cursor(K9FOM)).toBe('n1');
    expect((await uses(K9FOM)).map((u) => u.kind)).toEqual(['other']);
  });

  it('each key gets its share of the minute: a busy key does not starve the next one', async () => {
    await key(K51QV, 'ondo', 'a0', null);
    await key(K9FOM, 'ondo', 'b0', null);
    const sigs: Sig[] = [{ key: K51QV, signature: 'a0', slot: 1, tx: null }, { key: K9FOM, signature: 'b0', slot: 1, tx: null }];
    for (let i = 1; i <= 30; i++) sigs.push({ key: K51QV, signature: `a${i}`, slot: 1 + i, tx: tx(reference, 1 + i) }, { key: K9FOM, signature: `b${i}`, slot: 1 + i, tx: tx(reference, 1 + i) });
    await watchKeys(env, chain(sigs).deps, NOW);
    expect(await cursor(K51QV)).toBe('a20');
    expect(await cursor(K9FOM)).toBe('b20');
    const backlog = (await db.prepare('SELECT key, backlog FROM sol_keys ORDER BY key').all<{ key: string; backlog: number }>()).results;
    expect(backlog).toEqual([{ key: K51QV, backlog: 10 }, { key: K9FOM, backlog: 10 }]);
  });

  it('a first-run key with no history yet classifies its first transaction when it comes', async () => {
    await key(K7PT9, 'xstocks', null, null);
    await watchKeys(env, chain([]).deps, NOW);
    await watchKeys(env, chain([{ key: K7PT9, signature: 'first', slot: 5, tx: tx(mint, 5) }]).deps, NOW);
    expect([...new Set((await uses(K7PT9)).map((u) => u.signature))]).toEqual(['first']);
  });

  it('a freeze stays in the summary after 24 hours, one line per transaction with its count', async () => {
    await key(K51QV, 'ondo', 'f0', null);
    const many = tx(freeze) as any;
    many.blockTime = Math.floor(Date.parse(NOW) / 1000) - 30 * 86_400;
    const group = many.meta.innerInstructions.find((g: any) => g.instructions.some((i: any) => i.parsed?.type === 'freezeAccount'));
    const one = group.instructions.find((i: any) => i.parsed?.type === 'freezeAccount');
    group.instructions.push(structuredClone(one), structuredClone(one));
    await watchKeys(env, chain([{ key: K51QV, signature: 'f0', slot: 1, tx: null }, { key: K51QV, signature: 'f1', slot: 2, tx: many }]).deps, NOW);
    const s = JSON.parse((await db.prepare("SELECT json FROM sol_summary WHERE issuer = 'ondo'").first<{ json: string }>())!.json);
    expect(s.use_groups).toEqual([]);
    expect(s.notable.map((u: any) => [u.kind, u.signature, u.count])).toEqual([['freeze', 'f1', 3]]);
  });

  it('the notable query reads the partial index, not the whole history', async () => {
    const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${NOTABLE_SQL}`).bind('ondo').all<{ detail: string }>()).results.map((r) => r.detail).join(' | ');
    expect(plan).toContain('sol_uses_notable');
  });

  it('the multiplier key is never watched', async () => {
    await readAllMints(env, chain([]).deps, NOW.replace('18:01', '18:00'));
    const keys = (await db.prepare('SELECT key FROM sol_keys').all<{ key: string }>()).results.map((r) => r.key);
    expect(keys).not.toContain('S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS');
    expect(keys).toContain(K7PT9);
  });
});
