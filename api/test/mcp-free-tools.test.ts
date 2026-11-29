import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { IMPOSTORS } from '../src/registry.gen.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';
// @ts-ignore - vitest pool-workers handles ?raw imports
import b20Schema from '../../b20/schema.sql?raw';

// The free tools: check_address answers what GET /v1/address answers; find_token turns a ticker or
// a company name into the addresses pegproof knows, with the issuer of each, from memory (0 D1).

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };

const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const NVDA_LOOK_ALIKE = '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3';
const ONDO_NVDA = '0xf1b95ae4e7700b962714702ea53784dc8492a856';
const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i;

async function rpc(method: string, params: unknown, e: typeof env = env): Promise<any> {
  const res = await app.fetch(
    new Request('https://x/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }),
    e
  );
  return ((await res.json()) as any).result;
}
const call = (name: string, args: unknown, e: typeof env = env) => rpc('tools/call', { name, arguments: args }, e);

describe('MCP free tools', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });

  it('list_address_issuers equals GET /v1/lookup for an Ondo token, a registry token and an unlisted address; no data read with the B20 switch off', async () => {
    for (const address of [ONDO_NVDA, NVDA, '0x' + '12'.repeat(20)]) {
      await caches.default.delete(`https://x/v1/lookup/${address}`);
      const http = await (await app.fetch(new Request(`https://x/v1/lookup/${address}`), env)).json();
      const { proxy, counts } = budgetDb(env.DB);
      const result = await call('list_address_issuers', { address }, { ...env, DB: proxy });
      expect(result.isError, address).toBeUndefined();
      expect(result.structuredContent, address).toEqual(http);
      // The one statement is the usage count's write; no data is read.
      expect(counts.statements, address).toBe(1);
    }
    for (const address of ['', '0x12', 42]) expect((await call('list_address_issuers', { address })).isError, String(address)).toBe(true);
  });

  it('check_address equals the HTTP answer for a registry token, a look-alike and an Ondo token', async () => {
    for (const address of [ADBE, NVDA_LOOK_ALIKE, ONDO_NVDA]) {
      await caches.default.delete(`https://x/v1/address/${address}`);
      const http = await (await app.fetch(new Request(`https://x/v1/address/${address}`), env)).json();
      const result = await call('check_address', { address });
      expect(result.isError, address).toBeUndefined();
      expect(result.structuredContent, address).toEqual(http);
      expect(JSON.parse(result.content[0].text), address).toEqual(http);
    }
  });

  it('check_address rejects a non-address without reading data', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const result = await call('check_address', { address: 'NVDA' }, { ...env, DB: proxy });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Invalid address: expected 0x followed by 40 hex digits.');
    // The two statements are the usage counts' writes (mcp_usage, then mcp_errors with the reason); no data is read.
    expect(counts.statements).toBe(2);
  });

  const rows = (matches: any[]) => matches.map((m: any) => [m.issuer, m.ticker, m.chain_id]);

  it("find_token NVDA returns Robinhood's NVDA with its look-alikes, then every other issuer's NVDA token, chain by chain", async () => {
    const { matches, total } = (await call('find_token', { query: 'nvda' })).structuredContent;
    expect(rows(matches)).toEqual([
      ['robinhood', 'NVDA', 4663],
      ['ondo', 'NVDAon', 1],
      ['ondo', 'NVDAon', 56],
      ['ondo', 'NVDAon', 4663],
      ['xstocks', 'NVDAx', 1],
      ['xstocks', 'NVDAx', 56],
      ['bstocks', 'NVDAB', 56],
    ]);
    expect(total).toBe(7);
    const rh = matches[0];
    // A Robinhood Stock Token's ticker is the stock's: underlying says so, as list_address_issuers does.
    expect(rh).toMatchObject({ issuer_name: 'Robinhood', address: NVDA, chain_id: 4663, chain: 'Robinhood Chain', supply_checked: true, underlying: 'NVDA' });
    const expected = IMPOSTORS.filter((i) => i.classification === 'impostor' && i.mimics?.toLowerCase() === NVDA).map((i) => i.address);
    expect(rh.look_alikes.map((l: any) => l.address)).toEqual(expected);
    expect(rh.look_alikes.map((l: any) => l.address)).toContain(NVDA_LOOK_ALIKE);
    expect(matches[3]).toMatchObject({ issuer: 'ondo', underlying: 'NVDA', address: ONDO_NVDA, chain: 'Robinhood Chain', supply_checked: false, look_alikes: [] });
    expect(matches[4]).toMatchObject({ issuer: 'xstocks', chain: 'Ethereum' });
  });

  // Robinhood names SpaceX by its legal name ("Space Exploration Technologies Corp. Class A Common Stock"),
  // Ondo by its common one ("SpaceX"). Matching per issuer found only Ondo's token, and an assistant
  // could say Robinhood has none: a match at any issuer brings in the same stock at the others.
  it("find_token SpaceX finds Robinhood's SPCX first, then the other issuers'; the legal name finds them too", async () => {
    for (const query of ['SpaceX', 'Space Exploration', 'SPCX']) {
      const { matches } = (await call('find_token', { query })).structuredContent;
      expect(matches.map((m: any) => m.issuer), query).toEqual(['robinhood', 'ondo', 'ondo', 'ondo', 'xstocks', 'xstocks', 'bstocks']);
      expect(matches[0]).toMatchObject({ ticker: 'SPCX', underlying: 'SPCX', address: '0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea', supply_checked: true });
    }
  });

  // Another issuer's own ticker names that token, not the stock: it brings in no other issuer's token.
  it("find_token NVDAon returns Ondo's NVDAon only, on each of its chains", async () => {
    const { matches } = (await call('find_token', { query: 'NVDAon' })).structuredContent;
    expect(rows(matches)).toEqual([['ondo', 'NVDAon', 1], ['ondo', 'NVDAon', 56], ['ondo', 'NVDAon', 4663]]);
  });

  // The same for the other stock whose names differ: Ondo's "MicroStrategy" is Robinhood's "Strategy Inc.".
  it("find_token MicroStrategy finds Robinhood's MSTR first", async () => {
    const { matches } = (await call('find_token', { query: 'MicroStrategy' })).structuredContent;
    expect(rows(matches)[0]).toEqual(['robinhood', 'MSTR', 4663]);
    expect(matches.map((m: any) => m.underlying)).toEqual(Array(matches.length).fill('MSTR'));
  });

  it("find_token HOOD returns the other issuers' HOOD tokens, with the note on whose supply pegproof checks", async () => {
    const result = (await call('find_token', { query: 'HOOD' })).structuredContent;
    expect(result.matches.map((m: any) => m.issuer)).toEqual(['ondo', 'ondo', 'ondo', 'xstocks', 'xstocks', 'bstocks']);
    expect(result.note).toMatch(/pegproof does not check their supply/);
  });

  it("find_token matches a company name as a whole word: 'Nvidia' finds it, 'vid' finds nothing", async () => {
    const byName = (await call('find_token', { query: 'Nvidia' })).structuredContent.matches;
    expect(byName[0]).toMatchObject({ issuer: 'robinhood', ticker: 'NVDA' });
    expect((await call('find_token', { query: 'vid' })).structuredContent).toEqual({ query: 'vid', matches: [], total: 0, truncated: false });
    expect((await call('find_token', { query: 'tokenized' })).structuredContent.matches).toEqual([]);
  });

  // "ETF" is a word in many issuers' token names: the list stops at ten and says so.
  it('find_token says when it cut the list: total counts every match, truncated is true past ten', async () => {
    const etf = (await call('find_token', { query: 'ETF' })).structuredContent;
    expect(etf.matches).toHaveLength(10);
    expect(etf.total).toBeGreaterThan(10);
    expect(etf.truncated).toBe(true);
    const nvda = (await call('find_token', { query: 'NVDA' })).structuredContent;
    expect([nvda.total, nvda.truncated]).toEqual([nvda.matches.length, false]);
  });

  describe("with B20 on: Coinbase's tokens on Base", () => {
    const TSLAC = '0xb2000000000000000000001e800a7f5189430cd0';
    const CAKEC = '0xb200000000000000000000f215e4c890cfb7176b';
    const on = { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env;
    beforeEach(async () => {
      for (const stmt of (b20Schema as string).replace(/\/\*[\s\S]*?\*\//g, '').split(';').map((x) => x.trim()).filter(Boolean)) await env.DB.prepare(stmt).run();
      const tok = (address: string, symbol: string, name: string) => ({ address, symbol, name, decimals: 18, isin: null, aave: false, first_mint_date: null, listed_multiplier: '1', total_supply: '1', checks_as_of_block: null, supply: null, mint_path: null, minters: [], allowance: null, multiplier: null, admin_events: 0 });
      const summary = { version: 1, built_at: '2026-11-29T00:00:00Z', list: { last_check_day: '2026-11-29', last_ok_at: null, tokens: 2 }, tokens: [tok(TSLAC, 'TSLAc', 'Tesla Inc.'), tok(CAKEC, 'CAKEc', 'Cheesecake Factory Inc')], off_list_takes: [], takes: [] };
      await env.DB.prepare('INSERT OR REPLACE INTO b20_public_summary (id, json, list_day, built_at) VALUES (1, ?, ?, ?)').bind(JSON.stringify(summary), '2026-11-29', summary.built_at).run();
      await env.DB.prepare('INSERT OR REPLACE INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, 1, 2, ?)').bind(new Date().toISOString()).run();
    });

    it("TSLA: Robinhood's first, then Coinbase's on Base, whose supply pegproof checks too", async () => {
      const { matches } = (await call('find_token', { query: 'TSLA' }, on)).structuredContent;
      expect(rows(matches).slice(0, 2)).toEqual([['robinhood', 'TSLA', 4663], ['coinbase', 'TSLAc', 8453]]);
      expect(matches[1]).toMatchObject({ issuer_name: 'Coinbase', address: TSLAC, chain: 'Base', supply_checked: true, underlying: 'TSLA', name: 'Tesla Inc.' });
    });

    it('a stock only Coinbase lists, by its ticker, its symbol and its name', async () => {
      for (const query of ['CAKE', 'CAKEc', 'Cheesecake']) {
        const { matches } = (await call('find_token', { query }, on)).structuredContent;
        expect(rows(matches), query).toEqual([['coinbase', 'CAKEc', 8453]]);
      }
    });

    it('reads the B20 summary once; with B20 off, none and no Coinbase token', async () => {
      const b = budgetDb(env.DB);
      await call('find_token', { query: 'TSLA' }, { ...on, DB: b.proxy, B20_DB: b.proxy });
      // The usage count's write and the B20 summary.
      expect(b.counts.statements).toBe(2);
      const off = (await call('find_token', { query: 'TSLA' })).structuredContent.matches;
      expect(off.some((m: any) => m.issuer === 'coinbase')).toBe(false);
    });
  });

  it('find_token reads no data and refuses an empty or oversized query', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    await call('find_token', { query: 'AAPL' }, { ...env, DB: proxy });
    // The one statement is the usage count's write; no data is read.
    expect(counts.statements).toBe(1);
    for (const query of ['', '   ', 'x'.repeat(65), 42]) {
      const result = await call('find_token', { query });
      expect(result.isError, String(query)).toBe(true);
    }
  });

  it('tools/list lists the three, read-only, in plain words with a short first sentence', async () => {
    const { tools } = await rpc('tools/list', {});
    const free = tools.filter((t: any) => ['check_address', 'list_address_issuers', 'find_token'].includes(t.name));
    expect(free.map((t: any) => t.name)).toEqual(['check_address', 'list_address_issuers', 'find_token']);
    for (const t of free) {
      expect(t.annotations.readOnlyHint, t.name).toBe(true);
      expect(t.description, t.name).not.toMatch(VERDICT);
      expect(t.description.split(/(?<=[.:?])\s/)[0].length, t.name).toBeLessThanOrEqual(120);
      expect(t.inputSchema.type, t.name).toBe('object');
    }
  });
});
