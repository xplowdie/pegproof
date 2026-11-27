import { describe, it, expect } from 'vitest';
import { renderSliceShort, type Slice } from '../src/render/control.js';
import { renderStockTop, stockContents, versionLine } from '../src/render/stock-top.js';
import { renderStockOnlyPage } from '../src/render/stock-page.js';
import type { StockView } from '../src/stock-view.js';
import { placeholderPills } from '../src/pills/coinbase.js';

// The stock page's top block: cards, the short control grid, the look-alikes line; and the page a
// stock gets when Robinhood does not list it. Rendered from a fixed StockView.

const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i;
const slice = (question: Slice['question'], mark: Slice['mark'], summary: string): Slice => ({ question, mark, text: `${summary} (long)`, summary, short: `${summary} short`, sources: [] });
const ONDO = ['0xf6b1117ec07684d3958cad8beb1b302bfd21103f', '0x2494b603319d4d9f9715c9f4496d9e0364b59d93', '0xb197f36c25ba9b66960688882a4dc595c6b04309'];

function view(over: Partial<StockView> = {}): StockView {
  return {
    key: 'TSLA', ticker: 'TSLA', name: 'Tesla', isin: 'US88160R1014', issuers: 3, chains: 3,
    cards: [
      { issuer: 'robinhood', name: 'Robinhood', symbol: 'TSLA', chain_ids: [4663], addresses: ['0x322f0929c4625ed5bad873c95208d54e1c003b2d'], state: 'green', line: 'Supply checked, 23 min ago', stamp: { block: 116_442_834, time: '2026-11-17T11:37:00.000Z' }, source: null, primary: true, pills: placeholderPills('robinhood', '2026-11-09') },
      { issuer: 'ondo', name: 'Ondo Global Markets', symbol: 'TSLAon', chain_ids: [1, 56, 4663], addresses: ONDO, state: 'grey', line: 'Not checked yet', stamp: null, source: "Ondo Global Markets's published list, copied 2026-11-09", primary: false, pills: placeholderPills('ondo', '2026-11-09') },
      { issuer: 'xstocks', name: 'xStocks', symbol: 'TSLAx', chain_ids: [1, 56], addresses: ['0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0'], state: 'grey', line: 'Not checked yet', stamp: null, source: "xStocks's published list, copied 2026-11-09", primary: false, pills: null },
    ],
    grid: (['create', 'change', 'freeze', 'multiplier', 'supply'] as const).map((q, i) => ({
      question: q,
      label: ['Create tokens', 'Change the contract', 'Freeze or take', 'Set the multiplier', 'Supply = history'][i]!,
      cells: [
        { issuer: 'robinhood' as const, slice: slice(q, 'orange', `Robinhood ${q} & more`) },
        { issuer: 'ondo' as const, slice: q === 'change' ? slice(q, 'green', 'Behind timelocks, 2-hour delay') : null },
        { issuer: 'xstocks' as const, slice: slice(q, 'grey', 'not read yet') },
      ],
    })),
    coinbaseNote: true,
    lookAlikes: [{ address: '0x49eecfedd1c9a96e645fe745c1a422d17489ce41', name: 'United States Tesla Robinhood Token', of: 'Robinhood' }],
    ...over,
  };
}

const NOW = new Date('2026-11-17T12:00:00.000Z');

describe('renderStockTop', () => {
  const html = renderStockTop(view(), NOW);

  it('one title, the company; the ticker and ISIN under it; one line on who tokenizes it', () => {
    expect(html).toContain('<section class="stock-top">');
    expect(html).toContain('<nav class="crumbs" aria-label="Breadcrumb"><a href="/compare">Stocks</a></nav>');
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain('<h1>Tesla</h1>');
    expect(html).toContain('<p class="stock-id"><span class="tk">TSLA</span> ISIN US88160R1014</p>');
    expect(html).toContain('<p class="stock-lede">Tokenized by 3 issuers on 3 chains. One copy catalogued.</p>');
    expect(renderStockTop(view({ lookAlikes: [] }), NOW)).toContain('No copies catalogued.');
    expect(renderStockTop(view({ name: '' }), NOW)).toContain('<h1>TSLA</h1>');
    expect(stockContents(view())).toEqual([{ id: 'versions', label: 'Versions' }, { id: 'control', label: 'Who controls each version' }]);
  });

  it('the primary card carries its proof stamp; a list issuer\'s card says it is not checked yet', () => {
    const rh = html.slice(html.indexOf('id="robinhood"'), html.indexOf('</article>', html.indexOf('id="robinhood"')));
    expect(rh).toContain('<p class="proof"><span class="proof-bars" aria-hidden="true"></span>compared at block 116,442,834, 23 min ago</p>');
    const xs = html.slice(html.indexOf('id="xstocks"'), html.indexOf('</article>', html.indexOf('id="xstocks"')));
    expect(xs).toContain('<span class="st-line st-unchecked">');
    expect(xs).toContain('Not checked yet');
    expect(xs).not.toContain('class="proof"');
    expect(xs).toContain('<span class="mono-badge mono-xstocks" aria-hidden="true">x</span>');
    expect(rh).toContain('<span class="mono-badge mono-robinhood" aria-hidden="true">R</span>');
  });

  it('one rosette per version, with its answers grouped in words', () => {
    const roses = html.slice(html.indexOf('<section id="control"'), html.indexOf('<details class="answers">'));
    expect(roses.match(/<figure class="version-rose">/g)).toHaveLength(3);
    expect(roses.match(/<svg class="rose" width="60"/g)).toHaveLength(3);
    expect(roses).toContain('<figcaption><b>xStocks</b>');
  });

  it('versionLine groups the four design answers by their short words; supply is left to the card', () => {
    const sl = (q: Slice['question'], short: string): Slice => ({ question: q, mark: 'orange', text: 't', summary: 's', short, sources: [] });
    expect(versionLine([sl('create', 'One key'), sl('change', 'One key'), sl('freeze', 'One key'), sl('multiplier', 'One key'), sl('supply', '203 of 203')])).toBe('One key: create, change, freeze, multiplier.');
    expect(versionLine([sl('create', 'One key'), sl('change', '2 signatures'), null, sl('multiplier', 'One key'), null])).toBe('One key: create, multiplier. 2 signatures: change. Not read yet: freeze.');
  });

  it('a red state anywhere in the block yields no class containing "red"', () => {
    const red = view();
    red.cards[0] = { ...red.cards[0]!, state: 'red', line: '2 exceptions' };
    red.grid[0]!.cells[0] = { issuer: 'robinhood', slice: slice('create', 'red', 'seen') };
    expect(renderStockTop(red, NOW)).not.toMatch(/class="[^"]*red/);
  });

  it('one card per issuer, Robinhood primary; three Ondo addresses behind a details', () => {
    expect(html).toContain('<article class="stock-card primary" id="robinhood">');
    const ondo = html.slice(html.indexOf('id="ondo"'), html.indexOf('id="xstocks"'));
    expect(ondo).toContain('3 addresses');
    expect(ondo).toContain('<details>');
    for (const a of ONDO) expect(ondo).toContain(a);
    expect(ondo).toContain('Ethereum');
    expect(ondo).toContain('BNB Chain');
    expect(ondo).toContain('Robinhood Chain');
  });

  it('a card with pills shows the five-pill strip; a card without shows none', () => {
    for (const id of ['robinhood', 'ondo']) {
      const card = html.slice(html.indexOf(`id="${id}"`), html.indexOf('</article>', html.indexOf(`id="${id}"`)));
      expect(card, id).toContain('<div class="ck-strip">');
      for (const name of ['Supply', 'Minters', 'Multiplier', 'Token list', 'Issuer actions']) expect(card, `${id} ${name}`).toContain(name);
    }
    const xs = html.slice(html.indexOf('id="xstocks"'), html.indexOf('</article>', html.indexOf('id="xstocks"')));
    expect(xs).not.toContain('ck-strip');
  });

  it("a list issuer's state names its source in words, escaped", () => {
    expect(html).toContain('<p class="sc-source">Ondo Global Markets&#39;s published list, copied 2026-11-09</p>');
    expect(html).toContain('Not checked yet');
    expect(html).toContain('compared at block 116,442,834, 23 min ago');
  });

  it('no Coinbase card while the note is on; the note says when', () => {
    expect(html).not.toContain('id="coinbase"');
    expect(html).toContain('Coinbase&#39;s tokens on Base: shown with the first B20 report');
    expect(renderStockTop(view({ coinbaseNote: false }), NOW)).not.toContain('Coinbase&#39;s tokens on Base');
  });

  it('the grid: five short labels, each cell a mark and short words that open to the summary', () => {
    for (const l of ['Create tokens', 'Change the contract', 'Freeze or take', 'Set the multiplier', 'Supply = history']) expect(html).toContain(`<th scope="row">${l}</th>`);
    expect(html).toContain('<p>Robinhood create &amp; more</p>');
    expect(html).not.toContain('class="info"');
    expect(html).toContain('class="table-scroll"');
    expect(html.indexOf('<details class="answers"><summary>The five questions, answer by answer</summary>')).toBeLessThan(html.indexOf('<table class="stock-grid">'));
    expect(renderSliceShort(null)).toBe('<span class="muted">—</span>');
    const cell = renderSliceShort(slice('change', 'green', 'Behind timelocks, 2-hour delay'));
    expect(cell).toContain('cm-diamond');
    expect(cell).toContain('protected, or not possible');
    expect(cell).toContain('<p>Behind timelocks, 2-hour delay</p>');
  });

  it('the legend lists only the marks the grid shows', () => {
    const legend = html.slice(html.indexOf('<p class="ctl-legend">'), html.indexOf('</p>', html.indexOf('<p class="ctl-legend">')));
    expect(legend).toContain('cm-dot');
    expect(legend).toContain('cm-diamond');
    expect(legend).toContain('cm-ring');
    expect(legend).not.toContain('cm-differs');
    expect(legend).not.toContain('cm-open');
  });

  it('no middle dot in the visible text', () => {
    expect(html.replace(/<[^>]+>/g, ' ')).not.toContain('·');
  });

  it('the look-alikes are listed in the block itself, whole addresses, whichever issuer they copy', () => {
    expect(html).toContain('<details class="sc-lookalikes" id="stock-look-alikes"><summary>Look-alikes: 1</summary>');
    expect(html).toContain('<a href="/t/0x49eecfedd1c9a96e645fe745c1a422d17489ce41">United States Tesla Robinhood Token</a>, a copy of Robinhood&#39;s token: <code>0x49eecfedd1c9a96e645fe745c1a422d17489ce41</code>');
    expect(html).not.toContain('href="#look-alikes"');
    expect(renderStockTop(view({ lookAlikes: [] }), NOW)).toContain('<p class="sc-lookalikes">Look-alikes: none catalogued</p>');
  });

  it('an address is never shortened: a single one whole, linked to its page unless it is this page', () => {
    expect(html).not.toContain('…');
    const xs = html.slice(html.indexOf('id="xstocks"'), html.indexOf('</article>', html.indexOf('id="xstocks"')));
    expect(xs).toContain('<a href="/t/0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0"><code class="sc-addr">0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0</code></a>');
    const rh = html.slice(html.indexOf('id="robinhood"'), html.indexOf('</article>', html.indexOf('id="robinhood"')));
    expect(rh).toContain('<code class="sc-addr">0x322f0929c4625ed5bad873c95208d54e1c003b2d</code>');
    expect(rh).not.toContain('<a href="/t/0x322f');
    const ondo = html.slice(html.indexOf('id="ondo"'), html.indexOf('id="xstocks"'));
    for (const a of ONDO) expect(ondo).toContain(`<a href="/t/${a}"><code class="sc-addr">${a}</code></a>`);
  });

  it('no verdict words', () => {
    expect(html.replace(/<[^>]+>/g, ' ')).not.toMatch(VERDICT);
  });
});

describe('renderStockOnlyPage', () => {
  const hood = view({
    key: 'HOOD', ticker: 'HOOD', name: 'Robinhood Markets', isin: 'US7707001027', issuers: 2, chains: 3,
    cards: view().cards.slice(1).map((c) => ({ ...c, symbol: c.symbol.replace('TSLA', 'HOOD') })),
    lookAlikes: [],
  });
  const page = renderStockOnlyPage(hood, NOW);

  it('a whole page: nothing primary, the look-alikes section, the sources line', () => {
    expect(page.startsWith('<!doctype html>')).toBe(true);
    expect(page).not.toContain('stock-card primary');
    expect(page.match(/<h1\b/g)).toHaveLength(1);
    expect(page).toContain('<nav class="otp" aria-label="On this page"><p class="otp-h">On this page</p><a href="#versions">Versions</a><a href="#control">Who controls each version</a></nav>');
    expect(page).not.toContain('<h2 id="look-alikes">');
    expect(page).toContain('Look-alikes: none catalogued');
    expect(page).toMatch(/Sources: .*published list.*copied 2026-11-09/);
    const visible = page.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ');
    expect(visible).not.toMatch(VERDICT);
  });
});
