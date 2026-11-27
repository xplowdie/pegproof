import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { EXAMPLE_STOCKS, exampleStocks, matrixTabs, mostIssuers, type TopStock } from '../src/top-stocks.js';
import { renderStockMatrix, renderTopStocks } from '../src/render/stock-matrix.js';
import { controlRows, readComparison, type ControlRow } from '../src/comparison.js';
import { QUESTIONS } from '../src/control.js';
import { renderControlMark } from '../src/render/control.js';
import { escapeHtml } from '../src/render/layout.js';
import type { Stock, StockToken } from '../src/stocks.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';

// Most tokenized stocks and one stock across issuers as a dot matrix (spec 2026-11-26-home-first-screen).

const tok = (issuer: StockToken['issuer'], symbol: string): StockToken => ({ issuer, symbol, chain_ids: [1], address: '0x' + '1'.repeat(40), basis: 'published-list', page: null });
const stock = (key: string, tokens: StockToken[]): Stock => ({ key, ticker: key, name: `${key} Inc.`, isin: null, tokens });

describe('the example stocks and the most issuers', () => {
  // 2026-11-27: 41 stocks tie at all five issuers, so the home names well-known examples, Tesla first.
  const index = new Map<string, Stock>([
    ['NVDA', stock('NVDA', [tok('robinhood', 'NVDA'), tok('ondo', 'NVDAon'), tok('ondo', 'NVDAon2'), tok('xstocks', 'NVDAx'), tok('coinbase', 'NVDAc')])],
    ['AAOI', stock('AAOI', [tok('robinhood', 'AAOI'), tok('ondo', 'AAOIon'), tok('xstocks', 'AAOIx'), tok('coinbase', 'AAOIc'), tok('bstocks', 'AAOIB')])],
    ['TSLA', stock('TSLA', [tok('robinhood', 'TSLA'), tok('ondo', 'TSLAon'), tok('xstocks', 'TSLAx'), tok('coinbase', 'TSLAc'), tok('bstocks', 'TSLAB')])],
    ['ZZZ', stock('ZZZ', [tok('robinhood', 'ZZZ'), tok('ondo', 'ZZZon'), tok('xstocks', 'ZZZx'), tok('coinbase', 'ZZZc'), tok('bstocks', 'ZZZB')])],
    ['ONE', stock('ONE', [tok('xstocks', 'ONEx')])],
  ]);

  it('the examples in their fixed order, Tesla first, those not in the index left out; an issuer with several tokens counts once', () => {
    expect(EXAMPLE_STOCKS).toEqual(['TSLA', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'META', 'NFLX']);
    const ex = exampleStocks(index);
    expect(ex.map((s) => s.key)).toEqual(['TSLA', 'NVDA']);
    expect(ex[1]!.issuers).toEqual(['robinhood', 'coinbase', 'ondo', 'xstocks']);
    expect(ex[1]!.tokens.map((t) => t.symbol)).toEqual(['NVDA', 'NVDAc', 'NVDAon', 'NVDAx']);
  });

  it("each token links to its issuer's section of the stock's page", () => {
    expect(exampleStocks(index)[0]!.tokens.map((t) => t.page)).toEqual(['/t/TSLA#robinhood', '/t/TSLA#coinbase', '/t/TSLA#ondo', '/t/TSLA#xstocks', '/t/TSLA#bstocks']);
  });

  it('the most issuers any stock has, and how many stocks have that many', () => {
    expect(mostIssuers(index)).toEqual({ issuers: 5, count: 3 });
    expect(mostIssuers(new Map([['ONE', index.get('ONE')!]]))).toEqual({ issuers: 1, count: 1 });
  });

  it('the matrix tabs: the first five examples', () => {
    const t = (key: string): TopStock => ({ key, ticker: key, name: key, issuers: [], tokens: [] });
    expect(matrixTabs(['TSLA', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'GOOGL'].map(t)).map((s) => s.key)).toEqual(['TSLA', 'NVDA', 'AAPL', 'MSFT', 'AMZN']);
  });
});

describe('the dot matrix and the list', () => {
  let rows: ControlRow[];
  beforeEach(async () => {
    await applySchema(env.DB);
    rows = controlRows(await readComparison(env, new Date()));
  });

  const tabs: TopStock[] = [
    { key: 'TSLA', ticker: 'TSLA', name: 'Tesla', issuers: ['robinhood', 'ondo', 'xstocks', 'bstocks'], tokens: [{ issuer: 'robinhood', symbol: 'TSLA', page: '/t/TSLA' }, { issuer: 'ondo', symbol: 'TSLAon', page: '/t/TSLA' }, { issuer: 'xstocks', symbol: 'TSLAx', page: '/t/TSLA' }, { issuer: 'bstocks', symbol: 'TSLAB', page: '/t/TSLA' }] },
    { key: 'NVDA', ticker: 'NVDA', name: 'NVIDIA', issuers: ['robinhood', 'xstocks'], tokens: [{ issuer: 'robinhood', symbol: 'NVDA', page: '/t/NVDA' }, { issuer: 'xstocks', symbol: 'NVDAx', page: '/t/NVDA' }] },
  ];

  it('one radio tab per stock, the first checked, and every dot is its issuer slice mark with the answer in words', () => {
    const html = renderStockMatrix(tabs, rows);
    expect(html.match(/<input type="radio" name="mx"/g)).toHaveLength(2);
    expect(html).toContain('<input type="radio" name="mx" id="mx-0" class="mx-radio" checked>');
    expect(html).not.toContain('<script');
    // A column links to that issuer's section of the stock's page (/t/{key}#{issuer}).
    expect(html).toContain("A column leads to that issuer's part of the stock's page.");
    tabs.forEach((s, i) => {
      const panel = html.slice(html.indexOf(`id="mxp-${i}"`), html.indexOf('</table>', html.indexOf(`id="mxp-${i}"`)));
      for (const t of s.tokens) expect(panel, `${s.key} ${t.issuer}`).toContain(`<a href="${t.page}">${escapeHtml(t.symbol)}</a>`);
      for (const q of QUESTIONS) {
        const row = panel.slice(panel.indexOf(`<tr data-q="${q.id}">`), panel.indexOf('</tr>', panel.indexOf(`<tr data-q="${q.id}">`)));
        const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]!);
        expect(cells, `${s.key} ${q.id}`).toHaveLength(s.tokens.length);
        s.tokens.forEach((t, k) => {
          const slice = rows.find((r) => r.id === t.issuer)?.slices?.find((x) => x.question === q.id);
          expect(cells[k], `${s.key} ${t.issuer} ${q.id}`).toContain(renderControlMark(slice?.mark ?? 'grey'));
          if (slice) expect(cells[k]).toContain(escapeHtml(slice.summary));
        });
      }
    });
  });

  it('an issuer without answers gets grey marks, not read yet', () => {
    const bare = rows.map((r) => (r.id === 'bstocks' ? { ...r, slices: null } : r));
    const html = renderStockMatrix([tabs[0]!], bare);
    const row = html.slice(html.indexOf('<tr data-q="create">'), html.indexOf('</tr>', html.indexOf('<tr data-q="create">')));
    const last = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]!).at(-1)!;
    expect(last).toContain(renderControlMark('grey'));
    expect(last).toContain('not read yet');
  });

  it('the list: how many stocks have the most issuers, then the examples with their issuers, unranked; all stocks at /compare; no value column', () => {
    const html = renderTopStocks(tabs, 1375, { issuers: 5, count: 41 });
    expect(html).toContain('<h2 id="top-h">41 stocks have tokens from all five issuers</h2>');
    expect(html).toContain('<ul class="top-stocks">');
    expect(html).not.toContain('<ol');
    expect(html).toContain('<a href="/t/TSLA"><b>TSLA</b> Tesla</a>');
    expect((html.match(/class="mono-badge/g) ?? []).length).toBe(6);
    expect(html).not.toMatch(/\d issuers?</);
    expect(html).toContain('<a href="/compare">All 1,375 stocks</a>');
    expect(html).not.toContain('$');
    expect(renderTopStocks(tabs, 1375, { issuers: 4, count: 61 })).toContain('<h2 id="top-h">61 stocks have tokens from four issuers</h2>');
  });
});

describe('the home with both blocks', () => {
  beforeEach(async () => applySchema(env.DB));

  it('after the issuer cards and before this week; still 1 statement', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const html = await (await app.fetch(new Request('https://x/'), { ...env, DB: proxy } as typeof env)).text();
    expect(counts.statements).toBe(1);
    const at = (id: string) => html.indexOf(`id="${id}"`);
    expect(at('issuers')).toBeLessThan(at('top'));
    expect(at('top')).toBeLessThan(at('matrix'));
    expect(at('matrix')).toBeLessThan(at('events'));
    expect(html).toContain('<label for="mx-0">Tesla</label>');
    expect(html).toMatch(/<h2 id="top-h">\d+ stocks have tokens from (all five|four|three) issuers<\/h2>/);
  });
});
