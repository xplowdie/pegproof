import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { readSolStock } from '../src/sol-read.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { XSTOCKS, ONDO, M, NINE, D } from './helpers/solana-summaries.js';
import { applySchema as applySolanaSchema } from '../../solana/test/helpers/schema.js';
import { ISSUER_LISTS_AS_OF } from '../src/issuer-lists.gen.js';

const TSLAX = 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB';
const TSLAON = 'KeGv7bsfR4MheC1CkmnAVceoApjrkvBhHYjWb67ondo';
const JDQ = 'JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs';
const S7 = 'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS';
const NOW = new Date('2026-12-02T12:00:00.000Z');

const base = { program: 'token-2022', supply: null, permanent_delegate: null, pause_authority: null, paused: null, multiplier_authority: null, multiplier: null, new_multiplier: null, new_multiplier_at: null, transfer_hook_authority: null, transfer_hook_program: null, metadata_update_authority: null, name: null, default_state: null, confidential_authority: null, confidential_auto_approve: null };
const TSLAX_POWERS = { ...base, mint: TSLAX, decimals: 8, mint_authority: M, freeze_authority: JDQ, permanent_delegate: D, pause_authority: JDQ, paused: false, multiplier_authority: S7, multiplier: '1.0', new_multiplier: '1.25', new_multiplier_at: 1_795_000_000, symbol: 'TSLAx' };
const TSLAON_POWERS = { ...base, mint: TSLAON, decimals: 9, mint_authority: NINE, freeze_authority: '51QVxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', pause_authority: NINE, paused: false, multiplier_authority: NINE, multiplier: '1.0', symbol: 'TSLAon' };

async function use(mint: string, sig: string, slot: number, kind: string, amount: string | null, failed = 0) {
  await env.DB.prepare(
    "INSERT INTO sol_uses (signature, key, ix, issuer, kind, mint, listed, amount, from_addr, from_owner, to_addr, new_authority, detail, via, failed, slot, block_time, seen_at) VALUES (?, ?, 0, 'ondo', ?, ?, 1, ?, NULL, NULL, NULL, NULL, NULL, 'program:XzTT4XB8m7sLD2xi6snefSasaswsKCxx5Tifjondogm', ?, ?, ?, '2026-12-02T11:00:00.000Z')"
  ).bind(sig, NINE, kind, mint, amount, failed, slot, 1_796_000_000 + slot - 476_000_000).run();
}

async function seed() {
  __resetGuardianForTest();
  await applySchema(env.DB);
  await applySolanaSchema(env.DB);
  for (const s of [XSTOCKS, ONDO]) await env.DB.prepare('INSERT OR REPLACE INTO sol_summary (issuer, json, built_at) VALUES (?, ?, ?)').bind(s.issuer, JSON.stringify(s), s.read_at).run();
  for (const [mint, issuer, symbol, p] of [[TSLAX, 'xstocks', 'TSLAx', TSLAX_POWERS], [TSLAON, 'ondo', 'TSLAon', TSLAON_POWERS]] as const) {
    await env.DB.prepare("INSERT OR REPLACE INTO sol_state (mint, issuer, symbol, powers_json, slot, read_at) VALUES (?, ?, ?, ?, 476000000, '2026-12-01T18:00:00.000Z')").bind(mint, issuer, symbol, JSON.stringify(p)).run();
  }
  await env.DB.prepare("INSERT OR REPLACE INTO sol_supply (mint, supply, slot, read_at) VALUES (?, '15376030402466', 476000000, '2026-12-01T18:00:00.000Z'), (?, '1496750000000', 476000000, '2026-12-01T18:00:00.000Z')").bind(TSLAX, TSLAON).run();
  await env.DB.prepare('DELETE FROM sol_uses').run();
  await use(TSLAON, 'SigOld', 476_000_100, 'mint', '1000000000');
  await use(TSLAON, 'SigNew', 476_000_200, 'mint', '3200000000');
  await use(TSLAON, 'SigFailed', 476_000_300, 'mint', '9000000000', 1);
  for (const p of ['/t/TSLA', '/t/HOOD', '/t/KSS', '/v1/stock/TSLA']) await caches.default.delete(`https://x${p}`);
}

const get = (path: string, e: typeof env) => app.fetch(new Request(`https://x${path}`), e);
const on = (db: D1Database = env.DB) => ({ ...env, SOL_DB: db, SOLANA_PUBLIC: '1' }) as typeof env;
const throwing = new Proxy(env.DB, { get: () => () => { throw new Error('D1 down'); } }) as D1Database;

describe("a stock's Solana tokens", () => {
  beforeEach(seed);

  it('readSolStock reads every mint of the stock in one batch: state, supply, the multiplier in force, the newest use that did not fail', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const v = (await readSolStock({ ...env, SOL_DB: proxy, SOLANA_PUBLIC: '1' } as typeof env, [TSLAON, TSLAX], NOW))!;
    expect(counts.statements).toBe(5);
    expect(v.read_at).toBe(XSTOCKS.read_at);
    const [on, x] = v.mints;
    expect(on).toMatchObject({ mint: TSLAON, supply: '1496750000000', multiplier_now: '1.0' });
    expect(on!.state!.mint_authority).toBe(NINE);
    expect(on!.newest_use).toMatchObject({ signature: 'SigNew', kind: 'mint', amount: '3200000000', failed: false });
    // The scheduled multiplier took effect before NOW (2026-12-02 = 1,796,xxx,xxx s).
    expect(x).toMatchObject({ mint: TSLAX, multiplier_now: '1.25', newest_use: null });
    expect(v.via[JDQ]).toBe('squads');
    expect(v.via[M]).toBe('direct');
    // The multiplier key is not watched: how it acts is not read.
    expect(v.via[S7]).toBe('not watched');
  });

  it('readSolStock answers null when the Solana database fails, and an unread mint has a null state', async () => {
    expect(await readSolStock(on(throwing), [TSLAX], NOW)).toBeNull();
    const v = (await readSolStock(on(), ['XsUnreadXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX'], NOW))!;
    expect(v.mints[0]).toMatchObject({ state: null, supply: null, multiplier_now: null, newest_use: null });
  });

  it('/t/TSLA shows On Solana between who controls and the copycats, counts Solana as a chain, in one Solana batch', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/t/TSLA', on(proxy));
    expect(res.status).toBe(200);
    const html = await res.text();
    const at = (s: string) => html.indexOf(s);
    expect(at('id="on-solana-h"')).toBeGreaterThan(at('id="control-h"'));
    expect(at('id="on-solana-h"')).toBeLessThan(at('id="copycats-h"'));
    expect(html).toContain('href="#on-solana"');
    // B20 is off in the test env (no Base): Robinhood Chain, Ethereum, BNB Chain, and now Solana.
    expect(html).toMatch(/on 4 chains/);
    // Ondo's card first (the cards' order), every mint whole.
    expect(at(TSLAON)).toBeLessThan(at(TSLAX));
    expect(html).toContain('through a Squads multisig');
    expect(html).toContain('No permanent delegate');
    expect(html).toContain('1,496.75');
    expect(html).toContain('153,760.3');
    expect(html).toContain(`href="/v1/solana/${TSLAX}"`);
    expect(html).toContain('href="/ondo#on-solana"');
    // The copy date as generated (moves with every copy); the sentence is what this checks.
    expect(html).toContain(`From Ondo Global Markets&#39; and xStocks&#39; published lists, copied ${ISSUER_LISTS_AS_OF.ondo}.`);
    expect(html).toContain('xStocks&#39; keys on all its Solana tokens');
    expect(html).toContain('https://solscan.io/tx/SigNew');
    expect(html).not.toContain('SigFailed');
    // SOL_DB only (the proxy): the same five statements as readSolStock, in one batch.
    expect(counts.statements).toBe(5);
  });

  it('off, /t/TSLA has no On Solana and reads no Solana database; a stock with no mint reads none either', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const html = await (await get('/t/TSLA', { ...env, SOL_DB: proxy, SOLANA_PUBLIC: '0' } as typeof env)).text();
    expect(html).not.toContain('On Solana');
    expect(html).toMatch(/on 3 chains/);
    const kss = budgetDb(env.DB);
    const page = await (await get('/t/KSS', { ...env, SOL_DB: kss.proxy, SOLANA_PUBLIC: '1' } as typeof env)).text();
    expect(page).not.toContain('On Solana');
    expect(kss.counts.statements).toBe(0);
    expect(counts.statements).toBe(0);
  });

  it("a stock-only page (HOOD) has the section too; a failed Solana read keeps the page and the list's facts", async () => {
    const html = await (await get('/t/HOOD', on())).text();
    expect(html).toContain('id="on-solana-h"');
    expect(html).toContain('HOODx');
    expect(html).toContain('href="#on-solana"');
    await caches.default.delete('https://x/t/TSLA');
    const res = await get('/t/TSLA', on(throwing));
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('not available right now');
    expect(page).toContain(TSLAX);
  });

  it('/v1/solana/{mint} and get_solana_token name the stock and its page; a mint with no stock page names neither', async () => {
    const body = await (await get(`/v1/solana/${TSLAX}`, on())).json<any>();
    expect(Object.keys(body).slice(0, 5)).toEqual(['mint', 'issuer', 'symbol', 'underlying', 'page']);
    expect(body).toMatchObject({ mint: TSLAX, symbol: 'TSLAx', underlying: 'TSLA', page: 'https://pegproof.com/t/TSLA#on-solana' });
    const usdon = 'USDonXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX1';
    await env.DB.prepare("INSERT OR REPLACE INTO sol_state (mint, issuer, symbol, powers_json, slot, read_at) VALUES (?, 'ondo', 'USDon', ?, 476000000, '2026-12-01T18:00:00.000Z')").bind(usdon, JSON.stringify({ ...TSLAON_POWERS, mint: usdon, symbol: 'USDon' })).run();
    expect(await (await get(`/v1/solana/${usdon}`, on())).json<any>()).toMatchObject({ underlying: null, page: null });
  });

  it("a listed mint's /t address is a 301 to its stock's On Solana; the search box gets there too; off, it stays unknown", async () => {
    const res = await get(`/t/${TSLAX}`, on());
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('/t/TSLA#on-solana');
    const search = await get(`/search?q=${TSLAX}`, on());
    expect(search.headers.get('Location')).toBe(`/t/${TSLAX}`);
    await caches.default.delete(`https://x/t/${TSLAX}`);
    expect((await get(`/t/${TSLAX}`, { ...env, SOLANA_PUBLIC: '0' } as typeof env)).status).toBe(404);
  });

  it('/v1/stock/TSLA lists its Solana tokens beside the tokens while Solana is on, with no Solana read; off, no solana key', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const body = await (await get('/v1/stock/TSLA', on(proxy))).json<any>();
    expect(body.solana).toEqual([
      { issuer: 'ondo', symbol: 'TSLAon', mint: TSLAON, json: `https://pegproof.com/v1/solana/${TSLAON}` },
      { issuer: 'xstocks', symbol: 'TSLAx', mint: TSLAX, json: `https://pegproof.com/v1/solana/${TSLAX}` },
    ]);
    expect(body.tokens.some((t: any) => t.address === TSLAX)).toBe(false);
    expect(counts.statements).toBe(0);
    await caches.default.delete('https://x/v1/stock/TSLA');
    expect('solana' in (await (await get('/v1/stock/TSLA', { ...env, SOLANA_PUBLIC: '0' } as typeof env)).json<any>())).toBe(false);
  });
});
