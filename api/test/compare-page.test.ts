import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { listsTable } from '../src/stock-lists.js';
import { renderComparePage } from '../src/render/compare-page.js';
import type { B20View } from '../src/b20-read.js';
import { stockIndex } from '../src/stocks.js';
import { controlRows, readComparison } from '../src/comparison.js';
import { escapeHtml } from '../src/render/layout.js';
import { QUESTIONS } from '../src/control.js';
import { TILE_LABELS, tileToken } from '../src/render/control-tiles.js';
import { NO_LIST } from '../src/render/control-home.js';
import { money } from '../src/render/home-page.js';
import { holderLineOf } from '../src/stock-view.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';

// /compare: the five issuers' answers, then the issuers' lists side by side, every stock a row; the
// overlaps are the comparison and filter the rows; /compare.csv the same rows. /compare reads the
// comparison (1 statement with the B20 switch off); the CSV reads nothing.

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };
const get = (path: string, e: typeof env = env) => app.fetch(new Request(`https://x${path}`, { redirect: 'manual' }), e);
const TABLE = listsTable(stockIndex(), null);
const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i;
/** The issuer block, from its section to the section's end. */
const controlOf = (html: string) => html.slice(html.indexOf('id="control"'), html.indexOf('</section>', html.indexOf('id="control"')));
/** One issuer's row: from its <li> to the next row or the list's end (the answers fold has its own <li>s). */
const issuerRow = (control: string, id: string) => {
  const at = control.indexOf(`<li class="version" data-issuer="${id}">`);
  const next = control.indexOf('<li class="version"', at + 1);
  return control.slice(at, next === -1 ? control.indexOf('</ol>', at) : next);
};

describe('GET /compare', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });

  it('opens with the five issuers in value order: the five tiles, the holder line, the answers one tap away', async () => {
    const html = await (await get('/compare')).text();
    const rows = controlRows(await readComparison(env, new Date()));
    const control = controlOf(html);
    expect([...control.matchAll(/<li class="version" data-issuer="([a-z]+)">/g)].map((m) => m[1])).toEqual(rows.map((r) => r.id));
    const head = control.slice(control.indexOf('<div class="ct-row ct-head"'), control.indexOf('</div>', control.indexOf('<div class="ct-row ct-head"')));
    expect([...head.matchAll(/<span>([^<]+)<\/span>/g)].map((m) => m[1])).toEqual(QUESTIONS.map((q) => TILE_LABELS[q.id]));
    for (const r of rows) {
      const row = issuerRow(control, r.id);
      expect(row, r.id).toContain(`<a href="${r.page}">${escapeHtml(r.name)}</a>`);
      if (r.slices) {
        expect([...row.matchAll(/class="ct ct-(\w+)"/g)].map((m) => m[1]), r.id).toEqual(r.slices.map((s) => tileToken(s.mark)));
        for (const s of r.slices) expect(row, `${r.id} ${s.question}`).toContain(escapeHtml(s.summary));
      }
      expect(row, r.id).toContain(`<p class="holder-line">${escapeHtml(holderLineOf(r.id))}</p>`);
      if (r.value) expect(row, r.id).toContain(escapeHtml(money(r.value.usd)));
    }
    expect(control).not.toContain('class="rose"');
    expect(control).not.toContain('ctl-table');
    expect(control).not.toContain('ans-plain');
    expect(control.replace(/<[^>]+>/g, ' ')).not.toMatch(VERDICT);
    expect(html.indexOf('id="control"')).toBeLessThan(html.indexOf('id="lists"'));
  });

  it('an issuer with no answers: grey tiles, the no-list sentence, its holder line, no fold', () => {
    const control = controlOf(renderComparePage(TABLE, [{ id: 'bstocks', name: 'bStocks', where: 'Ethereum', page: '/bstocks', value: null, slices: null }]));
    expect((control.match(/class="ct ct-grey"/g) ?? []).length).toBe(5);
    expect(control).toContain(escapeHtml(NO_LIST));
    expect(control).toContain(`<p class="holder-line">${escapeHtml(holderLineOf('bstocks'))}</p>`);
    expect(control).not.toContain('ct-why');
  });

  it('escapes the sentences once', async () => {
    const [r] = controlRows(await readComparison(env, new Date()));
    const slices = r!.slices!.map((s) => (s.question === 'create' ? { ...s, summary: "S&P's minter" } : s));
    const control = controlOf(renderComparePage(TABLE, [{ ...r!, slices }]));
    expect(control).toContain('S&amp;P&#39;s minter');
    expect(control).not.toContain('&amp;amp;');
  });

  it('every stock a row, with its search text, issuers and chains; 1 D1 statement (the comparison)', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/compare', { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    const html = await res.text();
    expect(html).toContain('<title>pegproof — compare the issuers&#39; lists</title>');
    expect(html).toContain('<h1>Compare the issuers&#39; lists</h1>');
    expect(html).toContain(`${TABLE.total.toLocaleString('en-US')} stocks are tokenized by at least one issuer pegproof reads.`);
    expect((html.match(/<tr data-key="/g) ?? []).length).toBe(TABLE.total);
    // The filter reads each row's own words (ticker, name); data-search carries only what the row does not show.
    expect(html).toContain('<tr data-key="TSLA" data-search="us88160r1014" data-issuers="robinhood ondo xstocks" data-chains="1 56 4663"><th scope="row"><a href="/t/TSLA">TSLA</a> <span>Tesla</span></th>');
    expect(html).toContain('<span>SPDR S&amp;P 500 ETF Trust</span>');
    expect(html).toContain("(r.cells[0].textContent + ' ' + (r.getAttribute('data-search') || '')).toLowerCase()");
    expect(counts.statements).toBe(1);
    expect(html.length).toBeLessThan(500_000);
  });

  it('the overlap chips with their counts, the column sources, the footnote and the CSV link', async () => {
    const html = await (await get('/compare')).text();
    for (const o of TABLE.overlaps) expect(html, o.id).toContain(`data-overlap="${o.id}"`);
    expect(html).toContain(`On all three <b>${TABLE.overlaps.find((o) => o.id === 'every')!.count}</b>`);
    for (const c of TABLE.columns) expect(html, c.issuer).toContain(`<th scope="col">${c.name}<span class="muted">${c.count.toLocaleString('en-US')}, ${c.source}</span></th>`);
    expect(html).toContain('bStocks publishes no address list.');
    expect(html).toContain('href="/compare.csv"');
  });

  it('a cell links the stock page at its issuer, shows the chains and names the symbol', async () => {
    const html = await (await get('/compare')).text();
    expect(html).toContain('<a href="/t/TSLA#ondo" title="TSLAon">ETH BNB RHC</a>');
    const row = html.slice(html.indexOf('<tr data-key="TSLA"'), html.indexOf('</tr>', html.indexOf('<tr data-key="TSLA"')));
    expect(row).toContain('<a href="/t/TSLA#xstocks" title="TSLAx">ETH BNB</a>');
    expect(html).toContain('ETH Ethereum, BNB BNB Chain, RHC Robinhood Chain.');
    const kss = html.slice(html.indexOf('<tr data-key="KSS"'), html.indexOf('</tr>', html.indexOf('<tr data-key="KSS"')));
    expect((kss.match(/<td><\/td>/g) ?? []).length).toBe(2);
  });

  it('the old comparison is gone: no Tesla block, no issuer pills, no This week', async () => {
    const html = await (await get('/compare')).text();
    expect(html).not.toContain('Tesla (TSLA) across issuers');
    expect(html).not.toContain('class="ck-strip"');
    expect(html).not.toContain('This week');
  });

  it('the table scrolls in its own box; the filters are a script that only hides rows', async () => {
    const html = await (await get('/compare')).text();
    expect(html).toMatch(/<div class="table-scroll"><table class="lists"/);
    expect(html).toContain('id="lists-filter"');
    expect(html).toContain('Showing');
  });
});

describe('GET /compare.csv', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
  });

  it('the same rows as CSV, as a download, no D1 statement', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/compare.csv', { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="pegproof-issuer-lists.csv"');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    const lines = (await res.text()).trimEnd().split(/\r?\n/);
    expect(lines[0]!.startsWith('ticker,name,isin,robinhood_symbol')).toBe(true);
    expect(lines).toHaveLength(TABLE.total + 1);
    expect(counts.statements).toBe(0);
  });
});

describe('renderComparePage with the B20 switch on', () => {
  const b20 = (tokens: { symbol: string; address: string; name: string; isin: string | null }[]) =>
    ({ summary: { version: 1, built_at: '2026-11-17T00:00:00Z', list: { last_check_day: '2026-11-10', last_ok_at: null, tokens: tokens.length }, tokens }, lastBlock: 1, cursorTime: '2026-11-17T00:00:00Z' }) as unknown as B20View;
  const on = renderComparePage(listsTable(stockIndex(), b20([{ symbol: 'TSLAc', address: '0xb2' + '0'.repeat(38), name: 'Tesla Inc.', isin: 'US88160R1014' }, { symbol: 'ZZQQc', address: '0xb3' + '0'.repeat(38), name: 'Zz Qq Inc.', isin: null }])));
  const off = renderComparePage(TABLE);

  it('four columns put the pair chips behind "More"; three do not', () => {
    expect(on).toContain('<details class="more-chips"><summary>More</summary>');
    expect(on.slice(on.indexOf('<details class="more-chips">'))).toContain('data-overlap="both:robinhood+coinbase"');
    expect(off).not.toContain('<details class="more-chips">');
  });

  it('the footnote names whose supply pegproof checks', () => {
    expect(on).toContain('pegproof checks the supply of Robinhood&#39;s and Coinbase&#39;s tokens; the others are listed, not checked yet.');
    expect(off).toContain('pegproof checks the supply of Robinhood&#39;s tokens; the others are listed, not checked yet.');
  });

  it('the chain legend never repeats a name ("Base Base")', () => {
    expect(on).not.toContain('Base Base');
    expect(on).toMatch(/RHC Robinhood Chain, Base\./);
  });

  // Its page is served from B20's summary (withCoinbaseIndex), so its row links it like any other.
  it('a stock only Coinbase lists is a row that links its page', () => {
    const row = on.slice(on.indexOf('<tr data-key="ZZQQ"'), on.indexOf('</tr>', on.indexOf('<tr data-key="ZZQQ"')));
    expect(row).toContain('ZZQQ');
    expect(row).toContain('href="/t/ZZQQ');
  });
});
