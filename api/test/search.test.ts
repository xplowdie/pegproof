import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { searchTarget } from '../src/search.js';
import { listedTokens } from '../src/issuer-lists.js';
import { stockByKey } from '../src/stocks.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };
const TSLAX = '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0';

describe('searchTarget', () => {
  it.each([
    ['', '/'],
    ['   ', '/'],
    [TSLAX.toUpperCase().replace('0X', '0x'), `/t/${TSLAX}`],
    ['coinbase', '/coinbase'],
    ['Ondo', '/ondo'],
    ['xstocks', '/xstocks'],
    ['bStocks', '/bstocks'],
    ['robinhood', '/robinhood'],
    ['NVDA', '/t/NVDA'],
    [' tsla ', '/t/TSLA'],
    ['BRK.B', '/t/BRKB'],
    ['TSLAx', '/t/TSLA'],
    ['TSLAon', '/t/TSLA'],
    ['Tesla', '/t/TSLA'],
    ['zzzz', '/t/zzzz'],
    ['%', '/t/%25'],
    ['<script>', '/t/%3Cscript%3E'],
  ])('%s -> %s', (q, target) => {
    expect(searchTarget(q)).toBe(target);
  });

  it('a symbol of a stock listed outside the US goes to its address page', () => {
    expect(searchTarget('ULVRx')).toMatch(/^\/t\/0x[0-9a-f]{40}$/);
  });

  it('a symbol listed outside the US never lands on a US stock that shares its ticker: AI.FRx (Air Liquide) is not AIP (Arteris)', () => {
    const airLiquide = listedTokens().find((t) => t.symbol === 'AI.FRx')!;
    expect(airLiquide.underlying).toBe('AIP');
    expect(stockByKey('AIP')!.name).toMatch(/Arteris/);
    expect(searchTarget('AI.FRx')).toBe(`/t/${airLiquide.address}`);
  });

  it('a very long query goes to the suggestions page, encoded', () => {
    const q = 'a'.repeat(300);
    expect(searchTarget(q)).toBe(`/t/${q}`);
  });
});

describe('GET /search', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });

  it('a 302, never cached, with no D1 statement', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/search?q=TSLAx'), { ...env, DB: proxy });
    expect(res.status).toBe(302);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Location')).toBe('/t/TSLA');
    expect(counts.statements).toBe(0);
  });

  it('the suggestions page escapes what was typed', async () => {
    const res = await app.fetch(new Request('https://x/t/%3Cscript%3E'), env);
    expect(await res.text()).not.toContain('<script>alert');
  });
});

describe('the address page for other issuers', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });

  it("an xStocks address: a 200 page naming the issuer's list, each chain, no D1", async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request(`https://x/t/${TSLAX}`), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('TSLAx');
    expect(html).toContain('xStocks');
    expect(html).toContain('Ethereum');
    expect(html).toContain('BNB Chain');
    expect(html).toContain('/t/TSLA');
    expect(html).not.toMatch(/official/i);
    expect(counts.statements).toBe(0);
  });

  it('a stock listed outside the US: no line to a US stock that shares its ticker', async () => {
    const airLiquide = listedTokens().find((t) => t.symbol === 'AI.FRx')!;
    const res = await app.fetch(new Request(`https://x/t/${airLiquide.address}`), env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('AI.FRx');
    expect(html).not.toContain('/t/AIP');
    expect(html).not.toContain('Arteris');
  });

  it('an address on no list keeps the 404 it has today', async () => {
    const res = await app.fetch(new Request('https://x/t/0x1111111111111111111111111111111111111111'), env);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Not in the registry');
  });
});
