import { env as rawEnv } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import { crossCheck, readAllMints, runMinute } from '../src/tick.js';
import { getMeta } from '../src/store.js';
import { SOLANA_MINTS } from '../src/lists.gen.js';
import { accountFor, CHAINSTACK, rpcReply, testEnv } from './helpers/fake-rpc.js';

const db = (rawEnv as { DB: D1Database }).DB;
const env = testEnv(db);
const XSTOCK = SOLANA_MINTS.find((m) => m.issuer === 'xstocks')!.mint;

type Edit = (mint: string, acc: any) => any;
function fake(opts: { helius?: Edit; chain?: Edit; chainRefuses?: boolean } = {}) {
  const fetchFn = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body));
    if (req.method === 'getSignaturesForAddress') return rpcReply(req.id, []);
    const isChain = String(url) === CHAINSTACK;
    if (isChain && opts.chainRefuses) return new Response('no', { status: 429 });
    const edit = isChain ? opts.chain : opts.helius;
    const value = (req.params[0] as string[]).map((m, i) => (edit ? edit(m, accountFor(m, i)) : accountFor(m, i)));
    return rpcReply(req.id, { context: { slot: 2000 }, value });
  }) as typeof fetch;
  return { fetchFn, sleepFn: async () => {} };
}

const ext = (acc: any, name: string) => acc.data.parsed.info.extensions.find((e: any) => e.extension === name).state;
const newDelegate: Edit = (m, acc) => (m === XSTOCK && (ext(acc, 'permanentDelegate').delegate = 'Other'), acc);
const newMultiplier = (v: string): Edit => (m, acc) => (m === XSTOCK && (ext(acc, 'scaledUiAmountConfig').multiplier = v), acc);

describe('the hourly read through the second provider', () => {
  beforeAll(async () => {
    await applySchema(db);
  });
  beforeEach(async () => {
    await readAllMints(env, fake(), '2026-12-01T18:00:00.000Z');
  });

  it('identical answers store no disagreement and set xcheck_at', async () => {
    expect(await crossCheck(env, fake(), '2026-12-01T18:05:00.000Z')).toEqual([]);
    expect(await getMeta(db, 'xcheck_at')).toBe('2026-12-01T18:05:00.000Z');
    expect(JSON.parse((await getMeta(db, 'xcheck_last'))!)).toEqual([]);
  });

  it('a delegate that differs once is current but not confirmed; differing again the next hour it is confirmed and in the summary', async () => {
    expect(await crossCheck(env, fake({ chain: newDelegate }), '2026-12-01T18:05:00.000Z')).toEqual([]);
    expect(JSON.parse((await getMeta(db, 'xcheck_last'))!)).toEqual([{ mint: XSTOCK, field: 'permanent_delegate', primary: '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq', second: 'Other' }]);
    const confirmed = (await crossCheck(env, fake({ chain: newDelegate }), '2026-12-01T19:05:00.000Z'))!;
    expect(confirmed.map((d) => d.field)).toEqual(['permanent_delegate']);
    const s = JSON.parse((await db.prepare("SELECT json FROM sol_summary WHERE issuer = 'xstocks'").first<{ json: string }>())!.json);
    expect(s.sources).toEqual({ checked_at: '2026-12-01T19:05:00.000Z', disagree: confirmed });
  });

  it('a multiplier that moved between the two Helius reads is not compared', async () => {
    const opts = { helius: newMultiplier('1.5'), chain: newMultiplier('1.4') };
    await crossCheck(env, fake(opts), '2026-12-01T18:05:00.000Z');
    expect(JSON.parse((await getMeta(db, 'xcheck_last'))!)).toEqual([]);
    // Unmoved on Helius but different on the second provider: compared.
    await crossCheck(env, fake({ chain: newMultiplier('1.4') }), '2026-12-01T19:05:00.000Z');
    expect(JSON.parse((await getMeta(db, 'xcheck_last'))!).map((d: any) => d.field)).toEqual(['multiplier']);
  });

  it('a second-provider 429 leaves the previous result and records nothing', async () => {
    await crossCheck(env, fake(), '2026-12-01T18:05:00.000Z');
    await crossCheck(env, fake({ chainRefuses: true }), '2026-12-01T19:05:00.000Z');
    expect(await getMeta(db, 'xcheck_at')).toBe('2026-12-01T18:05:00.000Z');
  });

  it('runMinute runs it at minute 5 only', async () => {
    await runMinute(env, fake(), new Date('2026-12-01T18:07:00Z'));
    expect(await getMeta(db, 'xcheck_at')).toBeNull();
    await runMinute(env, fake(), new Date('2026-12-01T18:05:00Z'));
    expect(await getMeta(db, 'xcheck_at')).toBe('2026-12-01T18:05:00.000Z');
  });
});
