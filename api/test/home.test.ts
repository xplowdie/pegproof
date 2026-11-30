import { describe, it, expect } from 'vitest';
import { renderIndexPage, renderTokensPage, heatTone } from '../src/render/index-page.js';
import { HEAT, HEAT_FAINT_MAX, HEAT_NONE_MIX, THEME } from '../src/render/theme.js';
import { PAGE_CSS } from '../src/render/styles.js';
import { TABLE_SCRIPT } from '../src/render/chart-assets.js';
import { REGISTRY } from '../src/registry.gen.js';
import { NO_HOME_EXTRAS, type SiteSnapshot, type SiteSnapshotToken } from '../src/reads.js';

const NOW = new Date('2026-10-07T12:00:00.000Z');
const AT = '2026-10-07T11:55:00.000Z';

// Eleven real registry entries (names come from the bundle), each given one scenario below.
const R = REGISTRY.slice(0, 11);
const T = R.map((e) => e.ticker);
const [A, B, C, D, E, F, G, H, I, J, K] = T;

interface Case {
  change: number | null;
  usd: number | null;
  zero?: boolean;
  flags?: string[];
  history?: SiteSnapshotToken['history'];
}

const CASES: Case[] = [
  { change: 30, usd: 1e6, history: { status: 'match', diff: '0', checked_at: AT } }, // A grew, priced
  { change: 80, usd: null }, // B grew far, no price
  { change: 5, usd: 50e6 }, // C grew, most dollars added
  { change: 0.3, usd: 2e6, history: { status: 'ledger-behind', diff: null, checked_at: AT } }, // D flat
  { change: -0.4, usd: null, flags: ['r0a_divergence'] }, // E flat, needs attention
  { change: -12, usd: 10e6 }, // F shrank, priced
  { change: -50, usd: null }, // G shrank far, no price
  { change: -2, usd: 100e6 }, // H shrank, most dollars removed
  { change: null, usd: 3e6, history: { status: 'mismatch', diff: '-1', checked_at: AT } }, // I no history, needs attention
  { change: null, usd: 0, zero: true }, // J no supply outstanding
  { change: 1, usd: 5e5 }, // K grew a little
];

function token(i: number): SiteSnapshotToken {
  const e = R[i];
  const c = CASES[i];
  const supply = e.decimals === 18 ? '1000000000000000000000' : (1000n * 10n ** BigInt(e.decimals)).toString();
  return {
    token_id: i + 1, ticker: e.ticker, address: e.address, state_as_of_block: 64_000_000, state_as_of_time: AT,
    total_supply: c.zero ? '0' : supply, treasury_balance: '0', ui_multiplier: '1000000000000000000', ledger_as_of_block: 64_000_000,
    ledger_coverage_24h: 'complete', ledger_coverage_7d: 'complete', events_24h: 1, events_7d: 2, flags: c.flags ?? [],
    figures: {
      ticker: e.ticker, supply: c.zero ? 0 : 1000, price_usd: c.usd === null ? null : 1, price_updated_at: 1791206126, price_paused: false,
      usd: c.usd, change_7d_pct: c.change, change_30d_pct: null,
    },
    history: c.history ?? null,
  };
}

const SNAPSHOT: SiteSnapshot = {
  as_of_time: AT,
  as_of_block: 64_000_000,
  last_event_block: 64_000_000,
  tokens: CASES.map((_, i) => token(i)),
  aggregates: { total_usd: 171.5e6, priced_tokens: 8, measured_7d: 9, grew_7d: 4, shrank_7d: 3, flat_7d: 2, top_growing: [], top_shrinking: [] },
  sentence: 'x',
  history: { total: 3, match: 1, mismatch: 1, ledger_behind: 1, checked_at: AT },
};

const html = renderIndexPage(SNAPSHOT, NOW);

/** The markup between `start` and the next occurrence of `end` after it. */
function between(s: string, start: string, end: string): string {
  const a = s.indexOf(start);
  expect(a, start).toBeGreaterThan(-1);
  const b = s.indexOf(end, a + start.length);
  return s.slice(a, b < 0 ? undefined : b);
}

const movers = between(html, '<div class="wk-panel wk-movers">', '</section>');
const list = (variant: string, col: 'grow' | 'shrink') =>
  between(between(movers, `<div class="mv-list mv-${variant}"`, '<div class="mv-list'), `<div class="mv-col mv-${col}">`, '</div>');
const tickers = (s: string) => [...s.matchAll(/<span class="mv-tk">([^<]+)<\/span>/g)].map((m) => m[1]);

describe('homepage links', () => {
  it("Robinhood's tokens say nothing about Coinbase's: the menu has Coinbase's page", () => {
    expect(html).not.toContain('What is checked there');
  });
});

describe('homepage movers', () => {
  it('is the tokens card\'s second view, "Who grew, who shrank", with no heading of its own', () => {
    expect(html).toContain('<label for="wk-largest" class="seg-btn">Largest by value</label><label for="wk-movers" class="seg-btn">Who grew, who shrank</label>');
    expect(movers).not.toContain('<h2>');
    expect(html).not.toContain('Growing / shrinking');
  });

  it('the distribution bar counts shrank, flat and grew, and says what was left out', () => {
    expect(movers).toContain('<div class="dist-bar" aria-hidden="true"><i class="dist-down" style="width: 33.3%"></i><i class="dist-flat" style="width: 22.2%"></i><i class="dist-up" style="width: 44.4%"></i></div>');
    expect(movers).toContain('<span class="down"><b>3</b> shrank in supply</span>, <span class="muted"><b>2</b> flat (within ±0.5%)</span>, <span class="up"><b>4</b> grew</span>');
    expect(movers).toContain('1 without 7 days of history, 1 with no supply outstanding');
  });

  it('by % change: largest rises and falls first, with the ≈ USD beside them, nothing when unpriced', () => {
    expect(tickers(list('pct-all', 'grow'))).toEqual([B, A, C, K]);
    expect(tickers(list('pct-all', 'shrink'))).toEqual([G, F, H]);
    const b = list('pct-all', 'grow');
    expect(b).toContain(`<a class="mv" href="/t/${B}"><span class="mv-rk">1</span>`);
    expect(b).toContain(`<span class="mv-main up">+80.0%</span><span class="mv-side"></span></a>`);
    expect(b).toContain('<span class="mv-fill mv-fill-up" style="width: 100%"></span>');
    expect(list('pct-all', 'shrink')).toContain('<span class="mv-main down">−12.0%</span><span class="mv-side">≈ $10.00M</span>');
    expect(tickers(movers)).not.toContain(J); // no supply outstanding: never a mover
    expect(tickers(movers)).not.toContain(D); // within the flat band
  });

  it('by value moved: estimated dollars added or removed, priced tokens only, with the % beside them', () => {
    expect(tickers(list('usd', 'grow'))).toEqual([C, A, K]);
    expect(tickers(list('usd', 'shrink'))).toEqual([H, F]);
    expect(list('usd', 'grow')).toContain('<span class="mv-main up">+$2.38M</span><span class="mv-side">+5.0%</span>');
    expect(list('usd', 'shrink')).toContain('<span class="mv-main down">−$2.04M</span><span class="mv-side">−2.0%</span>');
    expect(tickers(between(movers, '<div class="mv-list mv-usd"', '<p class="mv-foot'))).not.toContain(B);
  });

  it('only tokens with a price: the % lists without the unpriced tokens', () => {
    expect(tickers(list('pct-priced', 'grow'))).toEqual([A, C, K]);
    expect(tickers(list('pct-priced', 'shrink'))).toEqual([F, H]);
  });

  it('switches mode and the price filter with CSS-only controls placed before the lists', () => {
    const order = ['id="mv-pct"', 'id="mv-usd"', 'id="mv-priced"', 'class="mv-list mv-pct-all"'].map((s) => movers.indexOf(s));
    expect(order.every((v, i) => v > -1 && (i === 0 || v > order[i - 1]))).toBe(true);
    expect(movers).toContain('<input class="sw-in" type="radio" name="mv-mode" id="mv-pct" checked>');
    expect(movers).toContain('<label for="mv-pct" class="seg-btn">By % change</label><label for="mv-usd" class="seg-btn">By value moved</label>');
    expect(movers).toContain('<label for="mv-priced" class="tog">Only tokens with a price</label>');
    expect(PAGE_CSS).toContain('#mv-pct:checked ~ #mv-priced:not(:checked) ~ .mv-pct-all, #mv-pct:checked ~ #mv-priced:checked ~ .mv-pct-priced, #mv-usd:checked ~ .mv-usd { display: grid; }');
    expect(PAGE_CSS).not.toContain(':has(');
  });

  it('the note follows the mode; the full table is a page of its own, linked under the address check', () => {
    expect(movers).toContain('<span class="mv-note mv-note-pct-all">Largest relative moves; tokens with little supply can swing far.</span>');
    expect(movers).toContain('<span class="mv-note mv-note-pct-priced">Largest relative moves among priced tokens.</span>');
    expect(movers).toContain('<span class="mv-note mv-note-usd">Estimated dollars minted or burned over 7 days, priced tokens only.</span>');
    expect(movers).not.toContain('See all');
    expect(html).toContain('<p class="tk-foot"><span>All 11, by value estimate</span></p>');
    expect(movers).not.toContain('Tick');
    expect(movers).not.toContain('issuance and redemption');
  });
});

// /robinhood/tokens: the whole table, under the #all-tokens anchor.
const tokensCard = between(renderTokensPage(SNAPSHOT, NOW, NO_HOME_EXTRAS), '<section class="card all-tokens" id="all-tokens">', '</section>');
const tbody = between(tokensCard, '<tbody>', '</tbody>');
const rowOf = (t: string) => between(tbody, `<tr data-search="${t.toLowerCase()} `, '</tr>');

describe('homepage all-tokens table', () => {
  it('is headed with the token count and a Table | Heatmap switch that works without JavaScript', () => {
    expect(tokensCard).toContain('<p class="label">11 tokens on Robinhood Chain</p><h2>All tokens</h2>');
    expect(tokensCard).toContain('<label for="tv-table" class="seg-btn">Table</label><label for="tv-heat" class="seg-btn">Heatmap</label>');
    const order = ['id="tv-table"', 'id="tv-heat"', 'class="tv-panel tv-table"', 'class="tv-panel tv-heat"'].map((s) => tokensCard.indexOf(s));
    expect(order.every((v, i) => v > -1 && (i === 0 || v > order[i - 1]))).toBe(true);
    expect(PAGE_CSS).toContain('#tv-table:checked ~ .tv-table, #tv-heat:checked ~ .tv-heat { display: block; }');
    // Without color-mix() a tile's tinted background would vanish, leaving light-theme ink on the light page.
    expect(PAGE_CSS).toContain('@supports not (background: color-mix(in srgb, currentColor 50%, transparent)) { .heat-tile { background: var(--surface); border: 1px solid var(--border); } .heat-tile, .heat-strong, .heat-strong:hover { color: var(--fg-strong); } .heat-up { box-shadow: inset 4px 0 0 var(--ok); } .heat-down { box-shadow: inset 4px 0 0 var(--down); } }');
  });

  it('chips carry their counts and start hidden; the filter keeps its id', () => {
    expect(tokensCard).toContain('<input id="token-filter" type="search" placeholder="Filter by ticker or name" hidden>');
    expect(tokensCard).toContain('<div class="chips" id="token-chips" hidden>');
    for (const [chip, label, n] of [['all', 'All', 11], ['priced', 'With a price', 8], ['up', 'Grew', 4], ['down', 'Shrank', 3], ['attn', 'Needs attention', 2]] as const) {
      expect(tokensCard).toContain(`<button type="button" class="chip" data-chip="${chip}" aria-pressed="${chip === 'all'}">${label} <b>${n}</b></button>`);
    }
    expect(rowOf(E)).toContain('data-attn="1"');
    expect(rowOf(I)).toContain('data-attn="1"');
    expect(rowOf(A)).toContain('data-attn="0" data-priced="1" data-move="up"');
    expect(rowOf(B)).toContain('data-priced="0" data-move="up"');
    expect(rowOf(D)).toContain('data-move="flat"');
    expect(rowOf(I)).toContain('data-move="none"');
  });

  it('sortable headers are buttons, and the value estimate is marked as the current descending sort', () => {
    expect(tokensCard).toContain('<th data-sort="ticker"><button type="button" class="sort-btn">Token <span class="sort-ind" aria-hidden="true">↕</span></button></th>');
    expect(tokensCard).toContain('<th class="num col-shares" data-sort="shares"><button type="button" class="sort-btn">Shares <span class="sort-ind" aria-hidden="true">↕</span></button></th>');
    expect(tokensCard).toContain('<th class="num col-usd" data-sort="usd" aria-sort="descending"><button type="button" class="sort-btn on">Value est. <span class="sort-ind" aria-hidden="true">↓</span></button></th>');
    expect(tokensCard).toContain('<th class="num" data-sort="change"><button type="button" class="sort-btn">7 days <span class="sort-ind" aria-hidden="true">↕</span></button></th>');
    expect(tokensCard.match(/aria-sort=/g)!.length).toBe(1);
  });

  it('without JavaScript every row renders, in the default order, and the footer says so', () => {
    expect(tbody.match(/<tr\b/g)!.length).toBe(11);
    expect(tbody).not.toMatch(/<tr[^>]*\shidden/);
    const at = (t: string) => tbody.indexOf(`<tr data-search="${t.toLowerCase()} `);
    // Priced rows by value; then the unpriced B, E, G (same shares, so by ticker: which tickers they
    // are depends on the registry's first eleven addresses); then J, which has no supply.
    const order = [H, C, F, I, D, A, K, ...[B, E, G].sort((x, y) => x.localeCompare(y)), J].map(at);
    expect(order.every((v, i) => v > -1 && (i === 0 || v > order[i - 1]))).toBe(true);
    expect(tokensCard).toContain('<p class="tk-foot"><span id="tokens-shown">Showing 11 of 11, sorted by value estimate</span> <span class="tk-act"><button type="button" class="btn" id="tokens-more" hidden>Show all</button> <a href="/tokens.csv">Download CSV</a></span></p>');
  });

  it('the 7-day cell is the change alone, with no mini-bar', () => {
    expect(rowOf(A)).toContain('<td class="num"><span class="up">+30.0%</span></td>');
    expect(tbody).not.toContain('minibar');
  });

  it('one Note column, empty when all is fine, otherwise saying what is wrong', () => {
    expect(tokensCard).not.toContain('col-status');
    expect(tokensCard).not.toContain('col-hist');
    expect(tokensCard).not.toContain('reconciles</span>');
    expect(tokensCard).toContain('<th class="col-note">Note</th>');
    expect(rowOf(A)).toContain('<td class="col-note"></td>');
    expect(rowOf(D)).toContain('<td class="col-note"></td>'); // waiting for the ledger is not a problem
    expect(rowOf(B)).toContain('<td class="col-note"></td>'); // not checked yet
    expect(rowOf(E)).toContain('<td class="col-note"><span class="note-warn">open finding</span></td>');
    expect(rowOf(I)).toContain('<td class="col-note"><span class="note-warn">does not reconcile</span></td>');
    // the "Needs attention" chip filters exactly the rows whose note is a warning
    for (const t of T) expect(rowOf(t).includes('data-attn="1"')).toBe(rowOf(t).includes('note-warn'));
  });

  it('the Note lists every problem of a row, and a never-snapshotted row says so without needing attention', () => {
    const page = renderTokensPage(
      {
        ...SNAPSHOT,
        tokens: SNAPSHOT.tokens.map((t, i) =>
          i === 8 ? { ...t, flags: ['collector_error'] } : i === 1 ? { ...t, state_as_of_block: null, state_as_of_time: null, total_supply: null } : t
        ),
      },
      NOW,
      NO_HOME_EXTRAS
    );
    const body = between(page, '<tbody>', '</tbody>');
    const row = (t: string) => between(body, `<tr data-search="${t.toLowerCase()} `, '</tr>');
    expect(row(I)).toContain('<td class="col-note"><span class="note-warn">collection problem on our side, does not reconcile</span></td>');
    expect(row(B)).toContain('<td class="col-note"><span class="muted">not measured yet</span></td>');
    expect(row(B)).toContain('data-attn="0"');
  });

  it('the details disclosure repeats the Note only when there is one', () => {
    expect(rowOf(A)).not.toContain('<dt>Note</dt>');
    expect(rowOf(A)).not.toContain('<dt>Status</dt>');
    expect(rowOf(A)).not.toContain('<dt>Full history</dt>');
    expect(rowOf(E)).toContain('<dt>Note</dt><dd><span class="note-warn">open finding</span></dd>');
    expect(rowOf(A)).toContain('<dt>Value est.</dt><dd>≈ $1.00M</dd>');
  });
});

describe('homepage heatmap', () => {
  const heat = tokensCard.slice(tokensCard.indexOf('<div class="tv-panel tv-heat">'));

  it('shows each priced token as a linked tile sized by ≈ USD and tinted by its 7-day change', () => {
    expect(heat).toContain(`<a class="heat-tile heat-down heat-faint" href="/t/${H}" style="flex: 320 1 320px; --t: 0.20"><b>${H}</b><span>−2.0%</span><span>≈ $100.00M</span></a>`);
    expect(heat).toContain(`<a class="heat-tile heat-up heat-strong" href="/t/${A}" style="flex: 92 1 92px; --t: 1.00"><b>${A}</b><span>+30.0%</span><span>≈ $1.00M</span></a>`);
    expect(heat).toContain(`<a class="heat-tile heat-none heat-faint" href="/t/${I}"`);
  });

  it('leaves out unpriced and zero-supply tokens, and says they are only in the table', () => {
    for (const t of [B, E, G, J]) expect(heat).not.toContain(`href="/t/${t}"`);
    expect(heat.match(/class="heat-tile/g)!.length).toBe(7);
    expect(heat).toContain('Box size: value estimate. Colour: 7-day change in supply');
    expect(heat).toContain('The 7 tokens with an on-chain price and supply outstanding. The others are only in the table view.');
  });

  it('picks the text colour from the tint strength, decided on the server', () => {
    expect(heatTone(null)).toEqual({ dir: 'none', strong: false, t: 0 });
    expect(heatTone(0)).toEqual({ dir: 'none', strong: false, t: 0 });
    // the same ±0.5% dead band as the distribution, the chips and the movers
    expect(heatTone(0.3).dir).toBe('none');
    expect(heatTone(-0.5).dir).toBe('none');
    expect(heatTone(0.51).dir).toBe('up');
    expect(heatTone(5)).toEqual({ dir: 'up', strong: false, t: 0.5 });
    expect(heatTone(-9.99).strong).toBe(false);
    expect(heatTone(-10)).toEqual({ dir: 'down', strong: true, t: 0 });
    expect(heatTone(-15)).toEqual({ dir: 'down', strong: true, t: 0.5 });
    expect(heatTone(400)).toEqual({ dir: 'up', strong: true, t: 1 });
    expect(PAGE_CSS).toContain('.heat-strong { color: var(--heat-ink);');
    expect(PAGE_CSS).toContain('.heat-faint { color: var(--fg-strong);');
  });
});

/** WCAG 2 contrast of two #rrggbb colours; `mix` blends a colour over another like color-mix in srgb. */
const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (c: number[]) => {
  const [r, g, b] = c.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: number[], b: number[]) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const mix = (a: string, b: string, pct: number) => rgb(a).map((v, i) => v * (pct / 100) + rgb(b)[i] * (1 - pct / 100));

describe('heatmap tile contrast', () => {
  for (const theme of ['dark', 'light'] as const) {
    const t = THEME[theme];
    const strongMin = parseFloat(HEAT[theme]['heat-strong-min']);
    for (const tint of ['ok', 'down'] as const) {
      it(`${theme}: text on a faint and on a strong --${tint} tile reaches 4.5:1 across the range`, () => {
        for (let p = 0; p <= HEAT_FAINT_MAX; p += 1) expect(ratio(mix(t[tint], t.surface, p), rgb(t['fg-strong']))).toBeGreaterThanOrEqual(4.5);
        for (let p = strongMin; p <= 100; p += 1) expect(ratio(mix(t[tint], t.surface, p), rgb(HEAT[theme]['heat-ink']))).toBeGreaterThanOrEqual(4.5);
      });
    }
    it(`${theme}: a tile without a 7-day change keeps readable text`, () => {
      expect(ratio(mix(t.fg, t.surface, HEAT_NONE_MIX), rgb(t['fg-strong']))).toBeGreaterThanOrEqual(4.5);
    });
  }
});

describe('tiles, preload and header sizing', () => {
  // ANT on 2026-11-20: listed that morning, its history loading overnight, and meanwhile "203 / 204" with an
  // amber tile and "does not reconcile" on its row.
  it('a token still loading its history is counted apart, without a band, and its row reads "history loading", muted', () => {
    const tokens = SNAPSHOT.tokens.map((t) => (t.ticker === I ? { ...t, history: { ...t.history!, loading: true as const } } : t));
    const page = renderIndexPage({ ...SNAPSHOT, tokens, history: { total: 3, match: 2, mismatch: 0, ledger_behind: 0, loading: 1, checked_at: AT } }, NOW);
    expect(page).toContain('<div class="tile" data-tile="history">');
    expect(page).toContain('1 still loading its history.');
    const row = between(between(page, '<tbody>', '</tbody>'), `<tr data-search="${I.toLowerCase()} `, '</tr>');
    expect(row).toContain('<td class="col-note"><span class="muted">history loading</span></td>');
    expect(row).not.toContain('data-attn="1"');
  });

  it('the full-history tile carries no band while tokens wait for the ledger, green only when all reconcile', () => {
    const behind = renderIndexPage({ ...SNAPSHOT, history: { total: 3, match: 2, mismatch: 0, ledger_behind: 1, checked_at: AT } }, NOW);
    expect(behind).toContain('<div class="tile" data-tile="history">');
    const all = renderIndexPage({ ...SNAPSHOT, history: { total: 3, match: 3, mismatch: 0, ledger_behind: 0, checked_at: AT } }, NOW);
    expect(all).toContain('<div class="tile ok" data-tile="history">');
    expect(html).toContain('<div class="tile warn" data-tile="history">');
  });

  it('muted placeholders in a tile figure read as small sans text on every page', () => {
    expect(PAGE_CSS).toMatch(/\n\.tile-fig \.muted \{ font: 400 15px\/1\.4 /);
    expect(PAGE_CSS).not.toContain('.card .tile-fig .muted');
  });

  it('large figures shrink on phones instead of breaking mid-number', () => {
    expect(PAGE_CSS).toContain('.tile-fig { font-size: clamp(16px, 5.2vw, 21px); overflow-wrap: normal; }');
  });

  it('the top bar buttons are at least 44 px square', () => {
    expect(PAGE_CSS).toContain('.hs-btn, .theme-toggle { min-width: 44px; min-height: 44px; }');
  });

  it('an opened row in the mobile table wraps its details instead of widening the table', () => {
    expect(PAGE_CSS).not.toContain('width: 11rem');
    expect(PAGE_CSS).toMatch(/\.row-more \{[^}]*width: auto; min-width: 0;/);
  });
});

describe('open findings and collection problems', () => {
  const withFlags = (flags: string[][]) =>
    renderIndexPage({ ...SNAPSHOT, tokens: SNAPSHOT.tokens.map((t, i) => ({ ...t, flags: flags[i] ?? [] })) }, NOW);

  it('the tile counts tokens with an open finding and names collection problems on our side separately', () => {
    const page = withFlags([['collector_error'], ['collector_error'], ['r0a_divergence', 'collector_error']]);
    const tile = between(page, 'data-tile="incidents">', '</div>');
    expect(tile).toContain('<p class="tile-label">Open findings</p><p class="tile-fig">1</p>');
    expect(tile).toContain('3 tokens with a collection problem on our side');
    expect(page).toContain('<div class="tile warn" data-tile="incidents">');
  });

  it('a collection problem alone turns the tile amber with 0 findings', () => {
    const page = withFlags([['collector_error']]);
    expect(between(page, 'data-tile="incidents">', '</div>')).toContain('<p class="tile-fig">0</p><p class="tile-note">1 token with a collection problem on our side; ');
    expect(page).toContain('<div class="tile warn" data-tile="incidents">');
  });

  it('a row names why it needs attention: an open finding, or a collection problem on our side', () => {
    const page = withFlags([['collector_error'], ['r0b_divergence']]);
    expect(page).toContain('<td class="col-note"><span class="note-warn">collection problem on our side</span></td>');
    expect(page).toContain('<td class="col-note"><span class="note-warn">open finding</span></td>');
    expect(page).not.toContain('interrupted');
  });
});

describe('homepage polish', () => {
  it('the full-history tile states the rule and the exceptions, not its own figure again', () => {
    const tile = between(html, '<div class="tile warn" data-tile="history">', '</div>');
    expect(tile).toContain('<p class="tile-fig">1 / 3</p>');
    expect(tile).toContain(
      '<p class="tile-note">Everything minted minus everything burned in the ledger equals the supply, for each token. 1 does not reconcile. 1 waiting for the ledger. Checked 5 min ago. <a href="/methodology#full-history-reconciliation">How this is checked</a></p>'
    );
    expect(tile).not.toContain('1 of 3');
  });

  it('has no "This week" label and no link row at the bottom of the page', () => {
    expect(html).not.toContain('This week');
    const main = between(html, '<main id="main">', '</main>');
    expect(main).not.toContain('class="link-row"');
    expect(main, 'the CSV is on /robinhood/tokens').not.toContain('href="/tokens.csv"');
    expect(renderTokensPage(SNAPSHOT, NOW, NO_HOME_EXTRAS).match(/href="\/tokens\.csv"/g)!.length).toBe(1);
  });

  it('the pager shows every remaining row in one click', () => {
    expect(TABLE_SCRIPT).not.toContain('STEP');
    expect(TABLE_SCRIPT).toContain("more.addEventListener('click', function () {\n    state.limit = body.rows.length;");
  });

  it('sparklines are drawn in a neutral colour, not the "ok" green', () => {
    expect(PAGE_CSS).toContain('svg.spark path { fill: none; stroke: var(--muted); stroke-width: 1.2; vector-effect: non-scaling-stroke; }');
  });
});
