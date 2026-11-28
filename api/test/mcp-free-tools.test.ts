import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { IMPOSTORS } from '../src/registry.gen.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';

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

  it("find_token NVDA returns Robinhood's NVDA with its look-alikes, then Ondo's NVDAon", async () => {
    const { matches } = (await call('find_token', { query: 'nvda' })).structuredContent;
    expect(matches.map((m: any) => [m.issuer, m.ticker])).toEqual([
      ['robinhood', 'NVDA'],
      ['ondo', 'NVDAon'],
    ]);
    const rh = matches[0];
    // A Robinhood Stock Token's ticker is the stock's: underlying says so, as list_address_issuers does.
    expect(rh).toMatchObject({ issuer_name: 'Robinhood', address: NVDA, chain_id: 4663, supply_checked: true, underlying: 'NVDA' });
    const expected = IMPOSTORS.filter((i) => i.classification === 'impostor' && i.mimics?.toLowerCase() === NVDA).map((i) => i.address);
    expect(rh.look_alikes.map((l: any) => l.address)).toEqual(expected);
    expect(rh.look_alikes.map((l: any) => l.address)).toContain(NVDA_LOOK_ALIKE);
    expect(matches[1]).toMatchObject({ issuer: 'ondo', underlying: 'NVDA', address: ONDO_NVDA, supply_checked: false, look_alikes: [] });
  });

  // Robinhood names SpaceX by its legal name ("Space Exploration Technologies Corp. Class A Common Stock"),
  // Ondo by its common one ("SpaceX"). Before 11-28, "SpaceX" found only Ondo's token and an assistant
  // could say Robinhood has none. A match at any issuer now brings in the same stock at the others.
  it("find_token SpaceX finds Robinhood's SPCX first, then Ondo's SPCXon; the legal name finds both too", async () => {
    for (const query of ['SpaceX', 'Space Exploration', 'SPCX']) {
      const { matches } = (await call('find_token', { query })).structuredContent;
      expect(matches.map((m: any) => [m.issuer, m.ticker]), query).toEqual([
        ['robinhood', 'SPCX'],
        ['ondo', 'SPCXon'],
      ]);
      expect(matches[0]).toMatchObject({ underlying: 'SPCX', address: '0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea', supply_checked: true });
    }
  });

  // Another issuer's own ticker names that one token, not the stock: it brings in no other issuer's token.
  it("find_token NVDAon returns Ondo's NVDAon only", async () => {
    const { matches } = (await call('find_token', { query: 'NVDAon' })).structuredContent;
    expect(matches.map((m: any) => [m.issuer, m.ticker])).toEqual([['ondo', 'NVDAon']]);
  });

  // The same for the other stock whose names differ: Ondo's "MicroStrategy" is Robinhood's "Strategy Inc.".
  it("find_token MicroStrategy finds Robinhood's MSTR first", async () => {
    const { matches } = (await call('find_token', { query: 'MicroStrategy' })).structuredContent;
    expect(matches.map((m: any) => [m.issuer, m.ticker])).toEqual([
      ['robinhood', 'MSTR'],
      ['ondo', 'MSTRon'],
    ]);
  });

  it("find_token HOOD returns Ondo's HOODon only, with the note that its supply is not checked", async () => {
    const result = (await call('find_token', { query: 'HOOD' })).structuredContent;
    expect(result.matches.map((m: any) => [m.issuer, m.ticker])).toEqual([['ondo', 'HOODon']]);
    expect(result.note).toMatch(/does not check that token's supply/);
  });

  it("find_token matches a company name as a whole word: 'Nvidia' finds it, 'vid' finds nothing", async () => {
    const byName = (await call('find_token', { query: 'Nvidia' })).structuredContent.matches;
    expect(byName[0]).toMatchObject({ issuer: 'robinhood', ticker: 'NVDA' });
    expect((await call('find_token', { query: 'vid' })).structuredContent).toEqual({ query: 'vid', matches: [], total: 0, truncated: false });
    expect((await call('find_token', { query: 'tokenized' })).structuredContent.matches).toEqual([]);
  });

  // "ETF" is a word in more than ten of Robinhood's token names: the list stops at ten and says so.
  it('find_token says when it cut the list: total counts every match, truncated is true past ten', async () => {
    const etf = (await call('find_token', { query: 'ETF' })).structuredContent;
    expect(etf.matches).toHaveLength(10);
    expect(etf.total).toBeGreaterThan(10);
    expect(etf.truncated).toBe(true);
    const nvda = (await call('find_token', { query: 'NVDA' })).structuredContent;
    expect([nvda.total, nvda.truncated]).toEqual([nvda.matches.length, false]);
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
