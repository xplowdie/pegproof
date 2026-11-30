import { describe, it, expect } from 'vitest';
import { VERIFY_SCRIPT } from '../api/src/render/token-page.js';
import { CONTENTS_SCRIPT, FOLD_LINK_SCRIPT } from '../api/src/render/layout.js';
import { CHART_RANGES_JS, TABLE_SCRIPT, TICK_LABELS_JS } from '../api/src/render/chart-assets.js';

/**
 * Inline page scripts run against small stand-ins for the elements they touch. Plain Node,
 * because the Workers runtime the api suite runs in refuses code built from strings.
 */
interface FakeEl {
  attrs: Map<string, string>;
  classes: Set<string>;
  hidden: boolean;
  tabIndex: number;
  textContent: string;
  listeners: Map<string, (e: unknown) => void>;
  getAttribute: (k: string) => string | null;
  setAttribute: (k: string, v: string) => void;
  removeAttribute: (k: string) => void;
  classList: { toggle: (c: string, on?: boolean) => void; contains: (c: string) => boolean };
  addEventListener: (t: string, f: (e: unknown) => void) => void;
  querySelector: (s: string) => FakeEl | null;
  click: () => void;
}

function el(attrs: Record<string, string> = {}, children: Record<string, FakeEl> = {}): FakeEl {
  const e: FakeEl = {
    attrs: new Map(Object.entries(attrs)),
    classes: new Set(),
    hidden: false,
    tabIndex: -1,
    textContent: '',
    listeners: new Map(),
    getAttribute: (k) => e.attrs.get(k) ?? null,
    setAttribute: (k, v) => void e.attrs.set(k, v),
    removeAttribute: (k) => void e.attrs.delete(k),
    classList: {
      toggle: (c, on) => void ((on ?? !e.classes.has(c)) ? e.classes.add(c) : e.classes.delete(c)),
      contains: (c) => e.classes.has(c),
    },
    addEventListener: (t, f) => void e.listeners.set(t, f),
    querySelector: (s) => children[s] ?? null,
    click: () => e.listeners.get('click')?.({}),
  };
  return e;
}

function verifyBox() {
  const terms = [el({ 'data-term': 'supply', 'data-name': 'token supply' }), el({ 'data-term': 'mult', 'data-name': 'multiplier' })];
  const calls = [el({ 'data-terms': 'supply shares value' }), el({ 'data-terms': 'mult shares' })];
  const selName = el();
  const sel = el({}, { b: selName });
  sel.hidden = true;
  const box = el();
  const all: Record<string, FakeEl[]> = { '.call[data-terms]': calls, '.term[data-term]': terms, '.expect input[type=checkbox]': [] };
  const q = (s: string) => (s === '.eq-sel' ? sel : null);
  Object.assign(box, { querySelector: q, querySelectorAll: (s: string) => all[s] ?? [] });
  new Function('document', VERIFY_SCRIPT)({ getElementById: (id: string) => (id === 'verify' ? box : null) });
  return { terms, calls, sel };
}

describe('Verify it yourself: picking a figure', () => {
  it('shows only the calls behind the picked figure', () => {
    const { terms, calls, sel } = verifyBox();
    terms[1].click();
    expect(calls.map((c) => c.hidden)).toEqual([true, false]);
    expect(terms[1].getAttribute('aria-pressed')).toBe('true');
    expect(sel.hidden).toBe(false);
  });

  it('picking the same figure again shows every call again', () => {
    const { terms, calls, sel } = verifyBox();
    terms[1].click();
    terms[1].click();
    expect(calls.map((c) => c.hidden)).toEqual([false, false]);
    expect(terms.map((t) => t.getAttribute('aria-pressed'))).toEqual(['false', 'false']);
    expect(terms[1].classList.contains('on')).toBe(false);
    expect(sel.hidden).toBe(true);
  });
});

function tokenTable(n: number) {
  const rows = Array.from({ length: n }, (_, i) => el({ 'data-order': String(i), 'data-search': `t${i}`, 'data-ticker': `T${i}`, 'data-priced': '1' }));
  const ids: Record<string, FakeEl> = {
    'token-filter': el(),
    'tokens-more': el(),
    'tokens-shown': el(),
  };
  const table = el();
  Object.assign(table, { tBodies: [{ rows, appendChild: () => undefined }], querySelectorAll: () => [] });
  ids.tokens = table;
  const doc = {
    getElementById: (id: string) => ids[id] ?? null,
    querySelectorAll: () => [],
  };
  new Function('document', TABLE_SCRIPT)(doc);
  return { rows, shown: ids['tokens-shown'], more: ids['tokens-more'] };
}

describe('All tokens table: the pager', () => {
  it('starts with 50 rows', () => {
    const { rows, shown } = tokenTable(80);
    expect(rows.filter((r) => !r.hidden).length).toBe(50);
    expect(shown.textContent).toBe('Showing 50 of 80, sorted by value estimate');
  });
});

describe('chart y-axis labels', () => {
  const tickLabels = new Function(`${TICK_LABELS_JS}; return tickLabels;`)() as (vals: number[], usd: boolean) => string[];

  it('keeps the short B / M / k form when it already tells the ticks apart', () => {
    expect(tickLabels([0, 500000, 1000000, 1500000], false)).toEqual(['0.00', '500.0k', '1.00M', '1.50M']);
    expect(tickLabels([20e6, 40e6], true)).toEqual(['$20.00M', '$40.00M']);
  });

  it('adds decimals until neighbouring ticks read differently on a narrow range', () => {
    const labels = tickLabels([1291000, 1291500, 1292000, 1292500, 1293000], false);
    expect(new Set(labels).size).toBe(5);
    expect(labels[0]).toBe('1.2910M');
    expect(labels[1]).toBe('1.2915M');
  });
});

describe('chart range buttons', () => {
  const rangeChoices = new Function(`${CHART_RANGES_JS}; return rangeChoices;`)() as (x: number[]) => [string, number][];
  const days = (n: number) => Array.from({ length: n + 1 }, (_, i) => 1_791_000_000 + i * 86_400);

  it('offers no buttons when every range would draw the same chart', () => {
    expect(rangeChoices(days(3))).toEqual([]);
    expect(rangeChoices(days(7))).toEqual([]);
    expect(rangeChoices([1_791_000_000])).toEqual([]);
  });

  it('offers a range only when the series is longer than it, plus All', () => {
    expect(rangeChoices(days(10))).toEqual([['7d', 7], ['All', 0]]);
    expect(rangeChoices(days(45))).toEqual([['7d', 7], ['30d', 30], ['All', 0]]);
    expect(rangeChoices(days(120))).toEqual([['7d', 7], ['30d', 30], ['90d', 90], ['All', 0]]);
  });
});

describe('On this page: the rail marks the section being read', () => {
  // Sections by id with their top edge relative to the viewport; the Control block holds How we
  // know and the keys, as on the issuer pages.
  function rail(tops: Record<string, number>, opts: { scrollY?: number; scrollHeight?: number; hash?: string; hidden?: boolean } = {}) {
    const ids = Object.keys(tops);
    const count = { reads: 0, writes: 0 };
    const links = ids.map((id) => {
      const a = el({ href: `#${id}` });
      const [set, remove] = [a.setAttribute, a.removeAttribute];
      a.setAttribute = (k, v) => (count.writes++, set(k, v));
      a.removeAttribute = (k) => (count.writes++, remove(k));
      return a;
    });
    const targets = Object.fromEntries(ids.map((id) => [id, { getBoundingClientRect: () => (count.reads++, { top: tops[id]! }) }]));
    // A rail hidden by CSS (below 1280 px) has no boxes.
    const nav = Object.assign(el(), { querySelectorAll: () => links, getClientRects: () => (opts.hidden ? [] : [{}]) });
    let onScroll: (() => void) | null = null;
    let onResize: (() => void) | null = null;
    const win = {
      innerHeight: 1000,
      scrollY: opts.scrollY ?? 2000,
      addEventListener: (t: string, f: () => void) => void (t === 'scroll' ? (onScroll = f) : t === 'resize' && (onResize = f)),
      requestAnimationFrame: (f: () => void) => f(),
      location: { hash: opts.hash ?? '' },
    };
    const doc = {
      querySelector: (s: string) => (s === '.otp' ? nav : null),
      getElementById: (id: string) => targets[id] ?? null,
      documentElement: { scrollHeight: opts.scrollHeight ?? 10_000 },
    };
    new Function('window', 'document', CONTENTS_SCRIPT)(win, doc);
    const current = () => ids.filter((_, i) => links[i]!.getAttribute('aria-current') === 'true');
    const scroll = (next: Record<string, number>) => {
      Object.assign(tops, next);
      onScroll?.();
    };
    const show = () => {
      opts.hidden = false;
      onResize?.();
    };
    return { current, scroll, count, show };
  }

  it('scrolling within the section already marked writes nothing to the links', () => {
    const r = rail({ control: -2000, 'power-h': 100, 'total-value': 1500 });
    r.count.writes = 0;
    r.scroll({ control: -2100, 'power-h': 0, 'total-value': 1400 });
    expect(r.current()).toEqual(['power-h']);
    expect(r.count.writes).toBe(0);
  });

  it('while the rail is hidden (narrow screens) it measures no section, and marks one once the window is wide', () => {
    const r = rail({ control: -2000, 'power-h': 100 }, { hidden: true });
    r.scroll({ control: -2100, 'power-h': 0 });
    expect(r.count.reads).toBe(0);
    expect(r.current()).toEqual([]);
    r.show();
    expect(r.current()).toEqual(['power-h']);
  });

  it('inside a section that holds others, the inner one being read is marked, not its container', () => {
    const r = rail({ control: -2000, 'how-we-know': -500, 'power-h': 100, 'total-value': 1500 });
    expect(r.current()).toEqual(['power-h']);
    // Past the keys' heading, reading the cards: still the keys.
    r.scroll({ control: -2600, 'how-we-know': -1100, 'power-h': -500, 'total-value': 900 });
    expect(r.current()).toEqual(['power-h']);
  });

  it('nothing is marked above the first section', () => {
    expect(rail({ control: 600, 'total-value': 1800 }, { scrollY: 0 }).current()).toEqual([]);
  });

  it('at the bottom, a section picked in the rail and on screen stays marked, not the last one', () => {
    const r = rail({ control: -3000, happened: 100, cite: 700 }, { scrollY: 9000, scrollHeight: 10_000, hash: '#happened' });
    expect(r.current()).toEqual(['happened']);
  });

  it('at the bottom of the page the last section shown is marked, even when short', () => {
    const r = rail({ control: -3000, happened: 200, cite: 700 }, { scrollY: 9000, scrollHeight: 10_000 });
    expect(r.current()).toEqual(['cite']);
  });
});

describe('a link to a fold opens it', () => {
  function page(hash: string) {
    type El = { tagName: string; open: boolean; closest: (sel: string) => El | null };
    const el = (tagName: string, inside: El | null = null): El => {
      const e: El = { tagName, open: false, closest: (sel) => (sel === 'details' ? (tagName === 'DETAILS' ? e : inside) : null) };
      return e;
    };
    const freeze = el('DETAILS');
    const folds: Record<string, El> = {
      'how-freeze': freeze,
      'how-create': el('DETAILS'),
      control: el('SECTION'),
      // A heading inside the Freeze fold.
      flags: el('H3', freeze),
    };
    let onClick: ((e: unknown) => void) | null = null;
    const doc = {
      getElementById: (id: string) => folds[id] ?? null,
      addEventListener: (t: string, f: (e: unknown) => void) => void (t === 'click' && (onClick = f)),
    };
    new Function('document', 'location', FOLD_LINK_SCRIPT)(doc, { hash });
    const click = (href: string | null) => onClick?.({ target: { closest: () => (href === null ? null : { getAttribute: () => href }) } });
    return { folds, click };
  }

  it('a link to something inside a fold opens that fold', () => {
    const p = page('#flags');
    expect(p.folds['how-freeze']!.open).toBe(true);
    const q = page('');
    q.click('#flags');
    expect(q.folds['how-freeze']!.open).toBe(true);
  });

  it('arriving with the fold in the address opens it', () => {
    expect(page('#how-freeze').folds['how-freeze']!.open).toBe(true);
  });

  it('a click on a link to a fold opens that fold only; other links and clicks change nothing', () => {
    const p = page('');
    p.click('#how-create');
    expect(p.folds['how-create']!.open).toBe(true);
    expect(p.folds['how-freeze']!.open).toBe(false);
    p.click('#control');
    p.click(null);
    expect(p.folds.control!.open).toBe(false);
  });
});
