import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { stockJson } from '../src/stock-json.js';
import { stockByKey } from '../src/stocks.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };
const uniqueIds = (html: string) => {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  return ids.length === new Set(ids).size;
};
const get = (path: string, e: typeof env = env) => app.fetch(new Request(`https://x${path}`, { redirect: 'manual' }), e);

const TSLA_ON_ETH = '0xf6b1117ec07684d3958cad8beb1b302bfd21103f';

describe('/t/{TICKER} is the stock page; /stock redirects to it', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });

  it('/stock/TSLA and /stock/tsla answer 301 to /t/TSLA', async () => {
    for (const path of ['/stock/TSLA', '/stock/tsla']) {
      const res = await get(path);
      expect(res.status, path).toBe(301);
      expect(res.headers.get('Location'), path).toBe('/t/TSLA');
    }
  });

  it('an unknown stock is a 404 page with the search box; a malformed one too', async () => {
    const res = await get('/stock/ZZZZ');
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('action="/search"');
    expect((await get('/stock/%3Cx%3E')).status).toBe(404);
  });

  it('/t/HOOD: a stock Robinhood does not list gets the stock-only page, 200, one statement', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/t/HOOD', { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<section class="stock-top">');
    expect(html).not.toContain('stock-card primary');
    for (const t of stockByKey('HOOD')!.tokens) expect(html).toContain(t.symbol);
    expect(counts.statements).toBe(1);
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(uniqueIds(html)).toBe(true);
  });

  it('/t/hood answers 301 to /t/HOOD', async () => {
    const res = await get('/t/hood');
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('/t/HOOD');
  });

  it('/t/TSLA before the token is processed: the stock block, then the note', async () => {
    const res = await get('/t/TSLA');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<article class="stock-card primary" id="robinhood">');
    expect(html.indexOf('class="stock-top"')).toBeLessThan(html.indexOf('not processed yet'));
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(uniqueIds(html)).toBe(true);
    expect(html).toContain('<nav class="otp" aria-label="On this page">');
  });

  it('/t/TSLA with the B20 switch off shows nothing of Coinbase but the note', async () => {
    const html = await (await get('/t/TSLA')).text();
    expect(html).not.toContain('id="coinbase"');
    expect(html).not.toContain('basescan.org');
    expect(html).toContain('Coinbase&#39;s tokens on Base: shown with the first B20 report.');
  });

  it("/t/BMNR lists the copy of Ondo's BMNRon, which Robinhood's own look-alike section does not hold", async () => {
    const html = await (await get('/t/BMNR')).text();
    expect(html).toContain('id="stock-look-alikes"');
    expect(html).toContain('0x05d8e73787acd02c70a9c43dd6f0443e3b8d3d77');
    expect(html).not.toContain('href="#look-alikes">see them');
  });

  it("another issuer's address page links its stock's page", async () => {
    const html = await (await get(`/t/${TSLA_ON_ETH}`)).text();
    expect(html).toContain('href="/t/TSLA"');
    expect(html).not.toContain('/stock/');
  });
});

describe('GET /v1/stock/{TICKER}', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });

  it('every token with its list source and date, any case of the ticker', async () => {
    const res = await get('/v1/stock/tsla');
    expect(res.status).toBe(200);
    const body = (await res.json()) as ReturnType<typeof stockJson>;
    expect(body.key).toBe('TSLA');
    expect(body.tokens.length).toBe(stockByKey('TSLA')!.tokens.length);
    for (const t of body.tokens) expect(t.list.as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const t of body.tokens) expect(Object.keys(t.checks ?? {})).toEqual(['supply', 'minters', 'multiplier', 'token_list', 'issuer_actions']);
    expect(JSON.stringify(body)).not.toMatch(/official/i);
  });

  it('an unknown stock is a 404 JSON error', async () => {
    const res = await get('/v1/stock/ZZZZ');
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error).toMatch(/ZZZZ/);
  });
});
