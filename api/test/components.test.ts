import { describe, it, expect } from 'vitest';
import { renderLabel, renderTile, renderTiles, renderVerdictBox } from '../src/render/components.js';
import { PILL_CSS, PILL_LEGEND_HTML, renderPill, renderPillStrip } from '../src/render/pills.js';
import { greyPill, rollUp, type Pill, type PillItem } from '../src/pills.js';
import { PILL_NAMES } from '../src/pill-types.js';
import { PAGE_CSS } from '../src/render/styles.js';

describe('shared components', () => {
  it('a label is escaped text in the label style', () => {
    expect(renderLabel('Johnson & Johnson')).toBe('<p class="label">Johnson &amp; Johnson</p>');
  });

  it('a metric tile: label, figure and note; a band only when it states integrity', () => {
    expect(renderTile({ label: 'Value est.', figureHtml: '≈ $1.00M', noteHtml: 'estimate' })).toBe(
      '<div class="tile"><p class="tile-label">Value est.</p><p class="tile-fig">≈ $1.00M</p><p class="tile-note">estimate</p></div>'
    );
    expect(renderTile({ key: 'incidents', label: 'Open incidents', figureHtml: '0', band: 'ok' })).toBe(
      '<div class="tile ok" data-tile="incidents"><p class="tile-label">Open incidents</p><p class="tile-fig">0</p></div>'
    );
    expect(renderTile({ label: 'x', figureHtml: '1', band: 'warn' })).toContain('<div class="tile warn">');
    expect(renderTiles(['<div class="tile">a</div>', '<div class="tile">b</div>'])).toBe(
      '<div class="tiles"><div class="tile">a</div><div class="tile">b</div></div>'
    );
  });

  it('a verdict box: an escaped one-line verdict over its body, banded ok, warn or neutral', () => {
    expect(renderVerdictBox({ lineText: 'All checks pass', band: 'ok', label: 'Checklist', bodyHtml: '<ul></ul>' })).toBe(
      '<section class="verdict ok" aria-label="Checklist"><p class="verdict-line">All checks pass</p><ul></ul></section>'
    );
    expect(renderVerdictBox({ lineText: 'Not published.' })).toBe('<section class="verdict"><p class="verdict-line">Not published.</p></section>');
    expect(renderVerdictBox({ lineText: '<b>', band: 'warn' })).toContain('<p class="verdict-line">&lt;b&gt;</p>');
  });
});

const SGOV = '0x92fd66527192e3e61d4ddd13322aa222de86f9b5';
const TX = '0x9f560ecdb95539a8f4e0ac66f0ef0ce447ed102fd521e3497aa98181317fed3f';
const ASOF = { kind: 'cursor', block: 110_119_020, time: '2026-11-09T14:30:53.565Z' } as const;

const item = (over: Partial<PillItem> = {}): PillItem => ({
  token: SGOV,
  symbol: 'SGOV',
  state: 'open',
  text: 'seven mints to an address not linked to Robinhood',
  txs: [TX],
  since: '2026-11-06',
  actions: [{ date: '2026-11-06', what: 'Asked Robinhood support <by email>' }],
  source: null,
  ...over,
});

const minters = (items: PillItem[]): Pill =>
  rollUp('minters', [{ ...greyPill('minters', ''), state: items.length ? 'open' : 'green', checked: 1, total: 1, items }], 'attributed emission addresses', ASOF);

describe('renderPill', () => {
  it('is a <details> whose summary carries the label, a glyph and the state in words', () => {
    const html = renderPill(minters([item()]), 4663);
    expect(html).toMatch(/^<details class="ck st-open"><summary><span class="st st-open st-20" aria-hidden="true">\?<\/span>Minters, 1 open<span class="sr">: open question<\/span><\/summary>/);
    expect(html).toContain('Minters: open question.');
  });

  it('lists each item with its tx on the chain explorer, 66 characters, escaped', () => {
    const html = renderPill(minters([item()]), 4663);
    expect(html).toContain(`href="https://robinhoodchain.blockscout.com/tx/${TX}"`);
    expect(TX).toHaveLength(66);
    expect(html).toContain('Open since 2026-11-06.');
    expect(html).toContain('2026-11-06: Asked Robinhood support &lt;by email&gt;');
    expect(html).toContain('Checked against: attributed emission addresses.');
    expect(html).toContain('as of block 110,119,020 at 2026-11-09 14:30 UTC');
  });

  it('a malformed tx is shown, never linked', () => {
    const html = renderPill(minters([item({ txs: ['0x12"><script>'] })]), 4663);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('blockscout.com/tx/0x12');
  });

  it('green, red and grey carry their words and glyphs', () => {
    expect(renderPill(minters([]), 4663)).toContain('<summary><span class="st st-adds st-20" aria-hidden="true">=</span>Minters<span class="sr">: adds up</span>');
    const red = renderPill(minters([item({ state: 'red', since: null, actions: [] })]), 8453);
    expect(red).toContain('<details class="ck st-differs"><summary><span class="st st-differs st-20" aria-hidden="true">≠</span>');
    expect(red).not.toMatch(/class="[^"]*red/);
    expect(red).toContain('Exception:');
    expect(red).toContain(`https://basescan.org/tx/${TX}`);
    const grey = renderPill(greyPill('supply', 'facts read on 2026-11-09', { kind: 'facts', day: '2026-11-09' }), 1);
    expect(grey).toContain('class="ck st-unchecked"');
    expect(grey).toContain('aria-hidden="true"></span>Supply<span class="sr">: not checked yet</span>');
    expect(grey).toContain('facts read on 2026-11-09');
  });
});

describe('renderPillStrip', () => {
  it('renders the five pills in the fixed order', () => {
    const pills = Object.fromEntries(PILL_NAMES.map((n) => [n, greyPill(n, 'not checked yet')])) as Record<(typeof PILL_NAMES)[number], Pill>;
    const html = renderPillStrip(pills, 4663);
    const labels = [...html.matchAll(/<\/span>([A-Za-z ]+)<span class="sr">/g)].map((m) => m[1]);
    expect(labels).toEqual(['Supply', 'Minters', 'Multiplier', 'Token list', 'Issuer actions']);
  });
});

describe('pill styles', () => {
  it('grey is dashed, open uses its own tokens, no :has()', () => {
    expect(PILL_CSS).toContain('.ck.st-unchecked > summary { border: 1px dashed var(--muted);');
    expect(PILL_CSS).toContain('.ck.st-open > summary { background: var(--open-tint); color: var(--open); }');
    expect(PILL_CSS).not.toContain(':has(');
    expect(PAGE_CSS).toContain(PILL_CSS);
  });

  it('the legend names every state in words', () => {
    for (const w of ['adds up', 'differs', 'open question', 'not checked yet']) expect(PILL_LEGEND_HTML).toContain(w);
    for (const g of ['>=<', '>≠<', '>?<', '"st st-unchecked st-20" aria-hidden="true"><']) expect(PILL_LEGEND_HTML).toContain(g);
  });
});
