import { describe, it, expect } from 'vitest';
import type { Slice } from '../src/render/control.js';
import { renderStockTop, stockContents } from '../src/render/stock-top.js';
import { renderStockOnlyPage } from '../src/render/stock-page.js';
import { versionTiles, type StockView } from '../src/stock-view.js';
import { placeholderPills } from '../src/pills/coinbase.js';
import { PAGE_CSS } from '../src/render/styles.js';

// The stock page's top block, comparison first (spec 2026-11-27 pages round): who controls each
// version as five tiles and a holder line per token, then the copycats; and the page a stock gets
// when Robinhood does not list it. Rendered from a fixed StockView.

const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i;
const slice = (question: Slice['question'], mark: Slice['mark'], summary: string): Slice => ({ question, mark, text: `${summary} (long)`, summary, short: `${summary} short`, sources: [] });
const ONDO = ['0xf6b1117ec07684d3958cad8beb1b302bfd21103f', '0x2494b603319d4d9f9715c9f4496d9e0364b59d93', '0xb197f36c25ba9b66960688882a4dc595c6b04309'];
const DESIGN = ['create', 'change', 'freeze', 'multiplier'] as const;
const RH = DESIGN.map((q) => slice(q, 'orange', `Robinhood ${q} & more`));
const OND = DESIGN.map((q) => (q === 'change' ? slice(q, 'green', 'Behind timelocks, 2-hour delay') : slice(q, 'grey', 'not read yet')));

function view(over: Partial<StockView> = {}): StockView {
  return {
    key: 'TSLA', ticker: 'TSLA', name: 'Tesla', isin: 'US88160R1014', issuers: 3, chains: 3,
    cards: [
      { issuer: 'robinhood', name: 'Robinhood', symbol: 'TSLA', chain_ids: [4663], addresses: ['0x322f0929c4625ed5bad873c95208d54e1c003b2d'], state: 'green', line: 'Supply checked, 23 min ago', stamp: { block: 116_442_834, time: '2026-11-17T11:37:00.000Z' }, source: null, primary: true, pills: placeholderPills('robinhood', '2026-11-09'), tiles: versionTiles(RH, 'green', 'Supply checked, 23 min ago'), holders: '11 holders; no key holds two powers.' },
      { issuer: 'ondo', name: 'Ondo Global Markets', symbol: 'TSLAon', chain_ids: [1, 56, 4663], addresses: ONDO, state: 'grey', line: 'Not checked yet', stamp: null, source: "Ondo Global Markets's published list, copied 2026-11-09", primary: false, pills: placeholderPills('ondo', '2026-11-09'), tiles: versionTiles(OND, 'grey', 'Not checked yet'), holders: 'A multisig needing 4 signatures holds three powers; another holds two.' },
      { issuer: 'xstocks', name: 'xStocks', symbol: 'TSLAx', chain_ids: [1, 56], addresses: ['0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0'], state: 'grey', line: 'Not checked yet', stamp: null, source: "xStocks's published list, copied 2026-11-09", primary: false, pills: null, tiles: versionTiles(null, 'grey', 'Not checked yet'), holders: '5 holders; no key holds two powers.' },
    ],
    coinbaseNote: true,
    lookAlikes: [{ address: '0x49eecfedd1c9a96e645fe745c1a422d17489ce41', name: 'United States Tesla Robinhood Token', of: 'Robinhood' }],
    coinbaseToken: null,
    ...over,
  };
}

const NOW = new Date('2026-11-17T12:00:00.000Z');
/** One version's row: from its <li> to the next version or the end of the list (Ondo's addresses are a nested list). */
const row = (html: string, id: string) => {
  const start = html.indexOf(`<li class="version`, html.indexOf(`id="${id}"`) - 40);
  const next = html.indexOf('<li class="version', start + 1);
  return html.slice(start, next === -1 ? html.indexOf('</ol>', start) : next);
};

describe('renderStockTop', () => {
  const html = renderStockTop(view(), NOW);

  it('one title, the stock tokenized; the ticker and ISIN under it; one sentence with the counts', () => {
    expect(html).toContain('<section class="stock-top">');
    expect(html).toContain('<nav class="crumbs" aria-label="Breadcrumb"><a href="/compare">Stocks</a></nav>');
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain('<h1>Tesla, tokenized</h1>');
    expect(html).toContain('<p class="stock-id"><span class="tk">TSLA</span> ISIN US88160R1014</p>');
    expect(html).toContain('<p class="stock-lede">3 issuers turn Tesla shares into tokens, on 3 chains. 1 copycat contract catalogued.</p>');
    expect(renderStockTop(view({ lookAlikes: [] }), NOW)).toContain('on 3 chains. No copycat contract catalogued.</p>');
    expect(renderStockTop(view({ issuers: 1, chains: 1 }), NOW)).toContain('1 issuer turns Tesla shares into tokens, on 1 chain.');
    expect(renderStockTop(view({ name: '' }), NOW)).toContain('<h1>TSLA, tokenized</h1>');
    expect(stockContents(view())).toEqual([{ id: 'control', label: 'Who controls each version' }, { id: 'copycats', label: 'Copycats' }]);
  });

  it('who controls each version comes before the copycats', () => {
    expect(html.indexOf('<section id="control"')).toBeGreaterThan(0);
    expect(html.indexOf('<section id="control"')).toBeLessThan(html.indexOf('<section id="copycats"'));
    expect(html).toContain('<h2 id="control-h">Who controls each version</h2>');
    expect(html).toContain('<div class="ct-row ct-head" aria-hidden="true">');
  });

  // 2026-11-27, preview 77fc01d2: on a desktop the versions sit two side by side, each column
  // under its own head of the five questions; a phone keeps one column and one head.
  it('two heads of the five questions, the second shown only where the versions sit two by two', () => {
    expect(html).toContain('<div class="ct-heads"><div class="ct-row ct-head" aria-hidden="true">');
    expect((html.match(/<div class="ct-row ct-head" aria-hidden="true">/g) ?? []).length).toBe(2);
    expect(PAGE_CSS).toContain('.ct-heads > .ct-head + .ct-head { display: none; }');
    // Inside the one 1024 px block (the site keeps three width breakpoints).
    const wide = PAGE_CSS.slice(PAGE_CSS.indexOf('@media (min-width: 1024px) {'), PAGE_CSS.indexOf('@media', PAGE_CSS.indexOf('@media (min-width: 1024px) {') + 1));
    // /compare's issuer rows (.iss-tiles) share the stock page's two columns.
    expect(wide).toContain('.stock-top .versions, .stock-top .ct-heads, .iss-tiles .versions, .iss-tiles .ct-heads { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 32px; }');
    expect(wide).toContain('.stock-top .ct-heads > .ct-head + .ct-head, .iss-tiles .ct-heads > .ct-head + .ct-head { display: grid; }');
  });

  it("one row per version, in the view's order, each the anchor of its issuer", () => {
    expect([...html.matchAll(/<li class="version[^"]*" id="([a-z]+)">/g)].map((m) => m[1])).toEqual(['robinhood', 'ondo', 'xstocks']);
    expect(html).toContain('<ol class="versions" id="versions">');
    expect(html).toContain('<li class="version primary" id="robinhood">');
  });

  it('each row: five tiles, the holder line, the answers fold', () => {
    for (const card of view().cards) {
      const r = row(html, card.issuer);
      expect((r.match(/class="ct ct-/g) ?? []).length, card.issuer).toBe(5);
      expect(r, card.issuer).toContain(`<p class="holder-line">${card.holders}</p>`);
      expect(r, card.issuer).toContain(`<details class="ct-why"><summary>`);
    }
    expect(row(html, 'ondo')).toContain('class="ct ct-match" title="Behind timelocks, 2-hour delay"');
    expect(row(html, 'robinhood')).toContain('title="Robinhood create &amp; more"');
  });

  it("the primary row carries its proof stamp; a list issuer's row says it is not checked yet, with its source", () => {
    const rh = row(html, 'robinhood');
    expect(rh).toContain('<p class="proof"><span class="proof-bars" aria-hidden="true"></span>compared at block 116,442,834, 23 min ago</p>');
    expect(rh).toContain('<span class="mono-badge mono-robinhood" aria-hidden="true">R</span>');
    const xs = row(html, 'xstocks');
    expect(xs).toContain('<span class="st-line st-unchecked">');
    expect(xs).toContain('Not checked yet');
    expect(xs).not.toContain('class="proof"');
    expect(html).toContain('<p class="sc-source">Ondo Global Markets&#39;s published list, copied 2026-11-09</p>');
  });

  it('no five-pill strip and no rosette in the block', () => {
    expect(html).not.toContain('ck-strip');
    expect(html).not.toContain('class="rose"');
    expect(html).not.toContain('stock-grid');
  });

  it('three Ondo addresses behind a details, every chain named', () => {
    const ondo = row(html, 'ondo');
    expect(ondo).toContain('3 addresses');
    for (const a of ONDO) expect(ondo).toContain(a);
    for (const c of ['Ethereum', 'BNB Chain', 'Robinhood Chain']) expect(ondo).toContain(c);
  });

  it('a red state anywhere in the block yields no class containing "red"', () => {
    const red = view();
    red.cards[0] = { ...red.cards[0]!, state: 'red', line: '2 exceptions', tiles: versionTiles([slice('create', 'red', 'seen')], 'red', '2 exceptions') };
    expect(renderStockTop(red, NOW)).not.toMatch(/class="[^"]*red/);
  });

  it('no Coinbase row while the note is on; the note says when', () => {
    expect(html).not.toContain('id="coinbase"');
    expect(html).toContain('Coinbase&#39;s tokens on Base: shown with the first B20 report');
    expect(renderStockTop(view({ coinbaseNote: false }), NOW)).not.toContain('Coinbase&#39;s tokens on Base');
  });

  it('the legend lists only the marks the tiles show', () => {
    const legend = html.slice(html.indexOf('<p class="ctl-legend">'), html.indexOf('</p>', html.indexOf('<p class="ctl-legend">')));
    expect(legend).toContain('cm-dot');
    expect(legend).toContain('cm-diamond');
    expect(legend).toContain('cm-ring');
    expect(legend).not.toContain('cm-differs');
    expect(legend).not.toContain('cm-open');
  });

  it('the copycats: one sentence, the list folded with whole addresses, whichever issuer they copy', () => {
    const cc = html.slice(html.indexOf('<section id="copycats"'));
    expect(cc).toContain('<h2 id="copycats-h">Copycats</h2>');
    expect(cc).toContain('<p>1 other contract copies this stock&#39;s token. Compare the whole address before you accept a token.</p>');
    expect(cc).toContain('<details class="sc-lookalikes" id="stock-look-alikes"><summary>The copy: 1</summary>');
    expect(cc).toContain('<a href="/t/0x49eecfedd1c9a96e645fe745c1a422d17489ce41">United States Tesla Robinhood Token</a>, a copy of Robinhood&#39;s token: <code>0x49eecfedd1c9a96e645fe745c1a422d17489ce41</code>');
    const none = renderStockTop(view({ lookAlikes: [] }), NOW);
    expect(none.slice(none.indexOf('<section id="copycats"'))).toContain('<p>None catalogued.</p>');
    const two = view({ lookAlikes: [...view().lookAlikes, { address: '0x' + '7'.repeat(40), name: 'Tesla xStock copy', of: 'xStocks' }] });
    expect(renderStockTop(two, NOW)).toContain('<p>2 other contracts copy this stock&#39;s tokens. Compare the whole address before you accept a token.</p>');
  });

  it('no middle dot in the visible text', () => {
    expect(html.replace(/<[^>]+>/g, ' ')).not.toContain('·');
  });

  it('an address is never shortened: a single one whole, linked to its page unless it is this page', () => {
    expect(html).not.toContain('…');
    expect(row(html, 'xstocks')).toContain('<a href="/t/0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0"><code class="sc-addr">0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0</code></a>');
    const rh = row(html, 'robinhood');
    expect(rh).toContain('<code class="sc-addr">0x322f0929c4625ed5bad873c95208d54e1c003b2d</code>');
    expect(rh).not.toContain('<a href="/t/0x322f');
    for (const a of ONDO) expect(row(html, 'ondo')).toContain(`<a href="/t/${a}"><code class="sc-addr">${a}</code></a>`);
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

  it('a whole page: nothing primary, the copycats section, the sources line', () => {
    expect(page.startsWith('<!doctype html>')).toBe(true);
    expect(page).not.toContain('version primary');
    expect(page.match(/<h1\b/g)).toHaveLength(1);
    expect(page).toContain('<nav class="otp" aria-label="On this page"><p class="otp-h">On this page</p><a href="#control">Who controls each version</a><a href="#copycats">Copycats</a></nav>');
    expect(page).toContain('<p>None catalogued.</p>');
    expect(page).toMatch(/Sources: .*published list.*copied 2026-11-09/);
    const visible = page.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ');
    expect(visible).not.toMatch(VERDICT);
  });
});
