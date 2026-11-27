import { describe, it, expect } from 'vitest';
import { renderAnswersFold, renderLargeTiles, renderTileHead, renderTiles, TILE_LABELS, type Tile } from '../src/render/control-tiles.js';
import { PAGE_CSS } from '../src/render/styles.js';

// The five small control tiles (spec 2026-11-27 pages round, control visual "A"): same order, labels
// and marks on every page but the home.

const tile = (question: Tile['question'], mark: Tile['mark'], summary = `${question} sentence`, short = `${question} short`): Tile => ({ question, mark, summary, short });
const FIVE: Tile[] = [tile('create', 'orange'), tile('change', 'green'), tile('freeze', 'orange'), tile('multiplier', 'red'), tile('supply', 'grey')];

describe('the small tiles', () => {
  it('the head names the five questions once, in order', () => {
    const head = renderTileHead();
    expect(head).toContain('<div class="ct-row ct-head" aria-hidden="true">');
    expect([...head.matchAll(/<span>([^<]+)<\/span>/g)].map((m) => m[1])).toEqual(['Who mints', 'Code change', 'Freeze', 'Multiplier', 'Supply']);
    expect(Object.values(TILE_LABELS)).toEqual(['Who mints', 'Code change', 'Freeze', 'Multiplier', 'Supply']);
  });

  it('five tiles in question order, each with its mark class, its sentence as title and its words for screen readers', () => {
    const html = renderTiles([...FIVE].reverse());
    expect([...html.matchAll(/class="ct ct-([a-z]+)"/g)].map((m) => m[1])).toEqual(['onekey', 'match', 'onekey', 'differs', 'grey']);
    expect(html).toContain('<span class="sr">Freeze: one key.</span>');
    expect(html).toContain('<span class="sr">Multiplier: exception.</span>');
    expect(html).toContain('<span class="sr">Supply: not checked yet.</span>');
    expect(renderTiles([tile('create', 'orange', 'a "b" <c>')])).toContain('title="a &quot;b&quot; &lt;c&gt;"');
  });

  it('a missing question is a grey tile, not read yet', () => {
    const html = renderTiles(FIVE.filter((t) => t.question !== 'multiplier'));
    expect([...html.matchAll(/class="ct ct-([a-z]+)"/g)].map((m) => m[1])).toEqual(['onekey', 'match', 'onekey', 'grey', 'grey']);
    expect(html).toContain('<span class="sr">Multiplier: not read yet.</span>');
  });

  it('no class contains "red", whatever the marks', () => {
    expect(renderTiles(FIVE)).not.toMatch(/class="[^"]*red/);
    expect(renderAnswersFold(FIVE, 'Robinhood')).not.toMatch(/class="[^"]*red/);
  });

  it('the answers fold lists the five sentences in order, under the issuer name', () => {
    const html = renderAnswersFold([...FIVE].reverse(), 'Robinhood');
    expect(html).toContain('<details class="ct-why"><summary>Robinhood&#39;s five answers</summary>');
    expect([...html.matchAll(/<li><b>([^<]+):<\/b>/g)].map((m) => m[1])).toEqual(['Who mints', 'Code change', 'Freeze', 'Multiplier', 'Supply']);
    expect(html).toContain('<li><b>Who mints:</b> create short. create sentence</li>');
  });

  it('the stylesheet lays the five out as one row of equal columns', () => {
    expect(PAGE_CSS).toContain('.ct-row { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr));');
  });

  // Preview 3a2654f2 (2026-11-27): on a wide screen the tiles stretched to 120 px each and read as
  // progress bars; and a fold's title showed no sign that it opens.
  it('the tiles stop at 460 px on a wide screen, the head with them', () => {
    expect(PAGE_CSS).toContain('.stock-top .ct-row, .iss-tiles .ct-row { max-width: 460px; }');
  });

  it("a fold's title shows that it opens, and that it closes", () => {
    expect(PAGE_CSS).toContain(".fold > summary.fold-h::after { content: '▸';");
    expect(PAGE_CSS).toContain(".fold[open] > summary.fold-h::after { content: '▾';");
    expect(PAGE_CSS).toContain('.fold > summary.fold-h::-webkit-details-marker { display: none; }');
  });
});

describe('the large tiles', () => {
  it('five tiles with the question, the mark and the short words, in question order; a missing one grey', () => {
    const html = renderLargeTiles([...FIVE].reverse().filter((t) => t.question !== 'freeze'));
    expect(html.startsWith('<div class="ct-large">')).toBe(true);
    expect([...html.matchAll(/class="ctg ct-([a-z]+)"/g)].map((m) => m[1])).toEqual(['onekey', 'match', 'grey', 'differs', 'grey']);
    expect([...html.matchAll(/<span class="ctg-q">([^<]+)<\/span>/g)].map((m) => m[1])).toEqual(['Who mints', 'Code change', 'Freeze', 'Multiplier', 'Supply']);
    expect(html).toContain('<span class="ctg-a">create short</span>');
    expect(html).toContain('<span class="ctg-a">Not read yet</span>');
    expect(html).toContain('<span class="sr">Freeze: not read yet.</span>');
    expect(html).not.toMatch(/class="[^"]*red/);
  });
});

describe('names that end in s, and the answers under the large tiles', () => {
  it("a name ending in s takes an apostrophe only: Ondo Global Markets' five answers", () => {
    expect(renderAnswersFold([], 'Ondo Global Markets')).toContain('<summary>Ondo Global Markets&#39; five answers</summary>');
    expect(renderAnswersFold([], 'Robinhood')).toContain('<summary>Robinhood&#39;s five answers</summary>');
  });

  it('on a wide screen the five answer sentences sit in five columns, one under each tile', () => {
    const wide = PAGE_CSS.slice(PAGE_CSS.indexOf('@media (min-width: 1024px) {'), PAGE_CSS.indexOf('@media', PAGE_CSS.indexOf('@media (min-width: 1024px) {') + 1));
    // div.: the base .ctl-qs rule comes later in the sheet; the element raises this one above it.
    expect(wide).toContain('div.ctl-qs { grid-template-columns: repeat(5, minmax(0, 1fr)); column-gap: 16px; }');
  });
});
