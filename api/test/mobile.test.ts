import { describe, it, expect } from 'vitest';
import { PAGE_CSS } from '../src/render/styles.js';
import { renderIndexPage, renderTokensPage } from '../src/render/index-page.js';
import { renderControlHome } from '../src/render/control-home.js';
import { renderEventsPage } from '../src/render/events-page.js';
import type { ControlRow } from '../src/comparison.js';
import type { HomeFigures } from '../src/home-figures.js';
import { QUESTIONS } from '../src/control.js';
import { renderComparePage } from '../src/render/compare-page.js';
import { placeholderPills } from '../src/pills/coinbase.js';
import { listsTable } from '../src/stock-lists.js';
import { renderTokenPage } from '../src/render/token-page.js';
import { renderReportsList } from '../src/render/reports-page.js';
import { renderMethodologyPage } from '../src/render/methodology-page.js';
import { renderStockOnlyPage } from '../src/render/stock-page.js';
import { stockIndex } from '../src/stocks.js';
import { renderB20Page } from '../src/render/b20-page.js';
import { renderDocsPage } from '../src/docs.js';
import { renderStatusPage } from '../src/render/status-page.js';
import { IMPOSTORS, REGISTRY } from '../src/registry.gen.js';
import type { EventRow, HomeExtras, SiteSnapshot, TokenPageSummaryRow, TokenSeriesJson } from '../src/reads.js';

const SCREEN = 375;
const GUTTERS = 2 * 16;
const MAX_FIXED_PX = SCREEN - GUTTERS;
const NOW = new Date('2026-10-07T12:00:00.000Z');

const NVDA = REGISTRY.find((e) => e.address === '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec')!;
const ADBE = REGISTRY.find((e) => e.address === '0x232b8ed6377be97813853b0ac104c4cda8378d1b')!;

const SNAPSHOT: SiteSnapshot = {
  as_of_time: '2026-10-07T11:55:00.000Z',
  as_of_block: 64_000_000,
  last_event_block: 64_000_000,
  tokens: [NVDA, ADBE].map((e, i) => ({
    token_id: i + 1, ticker: e.ticker, address: e.address, state_as_of_block: 64_000_000, state_as_of_time: '2026-10-07T11:55:00.000Z',
    total_supply: '123456789123456789123456789', treasury_balance: '0', ui_multiplier: '1000000000000000000', ledger_as_of_block: 64_000_000,
    ledger_coverage_24h: 'complete' as const, ledger_coverage_7d: 'complete' as const, events_24h: 1, events_7d: 2, flags: [],
    figures: { ticker: e.ticker, supply: 123_456_789.12, price_usd: 180, price_updated_at: 1791206126, price_paused: false, usd: 22_222_222_041.6, change_7d_pct: 2.5, change_30d_pct: null },
    history: { status: 'match' as const, diff: '0', checked_at: '2026-10-07T11:40:00.000Z' },
  })),
  aggregates: { total_usd: 44_444_444_083.2, priced_tokens: 2, measured_7d: 2, grew_7d: 2, shrank_7d: 0, flat_7d: 0, top_growing: [{ ticker: 'NVDA', change_7d_pct: 2.5 }], top_shrinking: [] },
  sentence: 'Over the last 7 days, the biggest rise in supply was NVDA +12.0%.',
  history: { total: 2, match: 2, mismatch: 0, ledger_behind: 0, checked_at: '2026-10-07T11:40:00.000Z' },
};

const EXTRAS: HomeExtras = {
  siteSeries: { built_day: '2026-10-07', sparklines: { [NVDA.address]: [1, 2, 3], [ADBE.address]: [3, 2, 1] }, total_usd: [['2026-10-06', 44_000_000_000, 2]] },
  latestWeek: '2026-w40',
};

const SUMMARY: TokenPageSummaryRow = {
  token_id: 1, ticker: 'NVDA', address: NVDA.address, state_as_of_block: 64_000_000, state_as_of_time: '2026-10-07T11:55:00.000Z',
  total_supply: '123456789123456789123456789', treasury_balance: '0', ui_multiplier: '1000000000000000000', ledger_as_of_block: 64_000_000,
  ledger_coverage_24h: 'complete', ledger_coverage_7d: 'complete', events_24h: 1, events_7d: 2, flags: '[]', updated_at: '2026-10-07T11:55:00.000Z',
  price_answer: '18000000000', price_decimals: 8, price_updated_at: 1791206126, price_paused: 0, supply_7d_ago: '100000000000000000000000000', supply_30d_ago: null,
  issues_24h: 1, redeems_24h: 0, net_supply_24h: '1000000000000000000', issues_7d: 2, redeems_7d: 1, net_supply_7d: '0',
  history_status: 'match', history_diff: '0', history_checked_at: '2026-10-07T11:40:00.000Z', history_snap_block: 64_000_000,
};

const EVENTS: EventRow[] = [
  { block: 64_000_001, tx_hash: `0x${'ab'.repeat(32)}`, log_index: 0, from_addr: '0x1111111111111111111111111111111111111111', to_addr: '0x2222222222222222222222222222222222222222', value: '1000000000000000000', kind: 'issue' },
];

const SERIES: TokenSeriesJson = {
  token_id: 1,
  built_day: '2026-10-06',
  multiplier_from: '2026-10-04',
  points: [
    ['2026-10-04', 63_000_000, '100000000000000000000000000', 100_000_000, 18_000_000_000],
    ['2026-10-05', 63_500_000, '110000000000000000000000000', 110_000_000, 19_800_000_000],
    ['2026-10-06', 63_900_000, '123456789000000000000000000', 123_456_789, 22_222_222_020],
  ],
  gaps: [],
};

const CONTROL_ROWS: ControlRow[] = (['bstocks', 'xstocks', 'ondo', 'robinhood', 'coinbase'] as const).map((id) => ({
  id, name: id, where: 'Ethereum, BNB Chain, Robinhood Chain, 1,516 tokens', page: `/${id}`, value: { usd: 1.03e9, source: 'CoinGecko', day: '2026-11-09' },
  slices: id === 'bstocks' ? null : QUESTIONS.map((q) => ({ question: q.id, mark: 'grey' as const, text: 'One minter address per chain; whether it is one key or several is not read yet', summary: 'One minter address per chain', short: 'Not read yet', sources: [] })),
}));

const FIGURES: HomeFigures = {
  equation: { status: 'adds', total: 203, match: 203, mismatch: 0, pending: 0, loading: 0, blocks: { from: 116_453_626, to: 116_453_626 }, time: '2026-10-07T11:50:00.000Z' },
  issuers: { shown: 5, read: 4 },
  stocks: { total: 1357, every: { count: 130, label: 'on all three' } },
  copycats: { total: 116, week: 7 },
  open: 2,
};

const PAGES: Record<string, string> = {
  '/': renderControlHome({ rows: CONTROL_ROWS, figures: FIGURES, now: NOW, events: [{ day: '2026-11-06', issuer: 'robinhood', symbol: 'SGOV', text: '7 mints to a contract not linked to Robinhood; the same amount was burned from it.', plain: 'Robinhood: 7 mints to a contract not linked to Robinhood', state: 'open', kind: 'open', txs: [], href: '/t/0x0', question: 'create' }] }),
  '/events': renderEventsPage([{ day: '2026-11-04', issuer: 'robinhood', symbol: 'SOXX', text: 'The 3-for-1 split took effect a trading day early.', plain: 'Robinhood set SOXX\'s multiplier to ×3 a trading day early', state: 'red', kind: 'exception', txs: ['0x' + 'ab'.repeat(32)], href: '/t/0x0', question: 'multiplier' }]),
  '/compare': renderComparePage(listsTable(stockIndex(), null)),
  '/robinhood': renderIndexPage(SNAPSHOT, NOW, EXTRAS),
  '/robinhood/tokens': renderTokensPage(SNAPSHOT, NOW, EXTRAS),
  '/t/NVDA': renderTokenPage(NVDA, SUMMARY, EVENTS, IMPOSTORS.filter((i) => i.mimics?.toLowerCase() === NVDA.address), NOW, { series: SERIES }),
  '/reports': renderReportsList([{ week: '2026-w40', frozen_at: '2026-10-03T01:10:00.000Z', ledger_complete: 1, supersedes: null }]),
  '/methodology': renderMethodologyPage(),
  '/b20': renderB20Page(),
  '/t/HOOD': renderStockOnlyPage({
    key: 'HOOD', ticker: 'HOOD', name: 'Robinhood Markets', isin: 'US7707001027', issuers: 2, chains: 3,
    cards: [
      { issuer: 'ondo', name: 'Ondo Global Markets', symbol: 'HOODon', chain_ids: [1, 56, 4663], addresses: ['0x998f02a9' + '0'.repeat(32), '0x19601179' + '0'.repeat(32), '0x43cac729' + '0'.repeat(32)], state: 'grey', line: 'Not checked yet', stamp: null, source: "Ondo Global Markets's published list, copied 2026-11-09", primary: false, pills: placeholderPills('ondo', '2026-11-09'), tiles: [], holders: 'Holders not read yet.' },
      { issuer: 'xstocks', name: 'xStocks', symbol: 'HOODx', chain_ids: [1, 56], addresses: ['0xe1385fdd' + '0'.repeat(32)], state: 'grey', line: 'Not checked yet', stamp: null, source: "xStocks's published list, copied 2026-11-09", primary: false, pills: placeholderPills('xstocks', '2026-11-09'), tiles: [], holders: 'Holders not read yet.' },
    ],
    coinbaseNote: true,
    lookAlikes: [],
    coinbaseToken: null,
  }, NOW),
  '/docs': renderDocsPage(),
  '/status': renderStatusPage(
    {
      days: [{ day: '2026-10-07', ticks_total: 72, ticks_ok: 70, ticks_incomplete: 1, incidents_opened: 1, incidents_resolved: 0, updated_at: '2026-10-07T11:50:00.000Z' }],
      firstDay: '2026-10-07', recordedDays: 1, allTotal: 72, allOk: 70, allIncomplete: 1,
      listCheck: { last_check_day: '2026-10-07', consecutive_failures: 0, last_ok_at: '2026-10-07T00:05:00.000Z', unlisted: 0, other_findings: 0 },
    },
    SNAPSHOT.history ?? null,
    NOW
  ),
};

/** Every @media block: its query and its body, found by brace matching. */
function mediaBlocks(css: string): { query: string; start: number; end: number; body: string }[] {
  const out: { query: string; start: number; end: number; body: string }[] = [];
  const re = /@media\s*([^{]+)\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    let depth = 1;
    let i = re.lastIndex;
    for (; i < css.length && depth > 0; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
    }
    out.push({ query: m[1].trim(), start: m.index, end: i, body: css.slice(re.lastIndex, i - 1) });
    re.lastIndex = i;
  }
  return out;
}

/** The sheet without rules that only apply on wider screens. */
function withoutWideOnly(css: string): string {
  let out = css;
  for (const b of mediaBlocks(css).filter((b) => b.query.includes('min-width')).reverse()) out = out.slice(0, b.start) + out.slice(b.end);
  return out;
}

const narrow = mediaBlocks(PAGE_CSS).find((b) => b.query === '(max-width: 720px)');

describe('375 px: nothing forces a horizontal page scroll', () => {
  it('no rule that applies on a phone fixes a width wider than the screen minus its gutters', () => {
    const css = withoutWideOnly(PAGE_CSS);
    for (const m of css.matchAll(/(?:^|[;{\s])(min-width|width|flex-basis)\s*:\s*(\d+(?:\.\d+)?)px/g)) {
      expect(Number(m[2]), `${m[1]}: ${m[2]}px`).toBeLessThanOrEqual(MAX_FIXED_PX);
    }
    for (const m of css.matchAll(/minmax\(\s*(\d+(?:\.\d+)?)px/g)) expect(Number(m[1])).toBeLessThanOrEqual(MAX_FIXED_PX);
  });

  it("the home's dot matrix fits five issuer columns in 358 px: tight cells, row names that wrap", () => {
    const rule = (sel: string) => new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`).exec(narrow!.body)?.[1] ?? '';
    // Measured on the preview 11-27: GOOGL's five symbols (the longest) fit 343 px (375 screen) at 4 px and 11.5 px.
    expect(rule('.mx-table th, .mx-table td')).toContain('padding: 8px 4px');
    expect(rule('.mx-table thead th')).toContain('font-size: 11.5px');
    expect(rule('.mx-table th[scope="row"]')).toContain('white-space: normal');
  });

  it('long code scrolls inside itself and long words break', () => {
    expect(/\npre \{([^}]*)\}/.exec(PAGE_CSS)![1]).toContain('overflow-x: auto');
    expect(/\nbody \{([^}]*)\}/.exec(PAGE_CSS)![1]).toContain('overflow-wrap: break-word');
  });

  for (const [path, html] of Object.entries(PAGES)) {
    it(`${path}: device-width viewport, every table in a scroll container, no wide fixed size in markup`, () => {
      expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
      const tables = (html.match(/<table\b/g) ?? []).length;
      expect((html.match(/<div class="table-scroll">\s*<table\b/g) ?? []).length).toBe(tables);
      for (const m of html.matchAll(/\swidth="(\d+)"/g)) expect(Number(m[1])).toBeLessThanOrEqual(MAX_FIXED_PX);
      expect(html).not.toMatch(/style="[^"]*width:\s*\d{3,}px/);
    });
  }
});

describe('below 720 px', () => {
  it('has three width breakpoints: the phone at 720 px, the sidebar at 1024 px, the contents rail at 1280 px', () => {
    expect(narrow).toBeDefined();
    expect(mediaBlocks(PAGE_CSS).filter((b) => /width/.test(b.query)).map((b) => b.query).sort()).toEqual(['(max-width: 720px)', '(min-width: 1024px)', '(min-width: 1280px)']);
  });

  it('search and links collapse behind visible "Search" and "Menu" labels, and open without JavaScript', () => {
    const html = PAGES['/robinhood'];
    // The label text is both what is seen and the checkbox's accessible name.
    for (const s of ['<input class="hs-toggle" type="checkbox" id="hs-search">', '<label class="hs-btn hs-search-btn" for="hs-search">Search</label>', '<input class="hs-toggle" type="checkbox" id="hs-menu">', '<label class="hs-btn" for="hs-menu">Menu</label>']) {
      expect(html).toContain(s);
    }
    // The `~` rules need both checkboxes before the search form and the links.
    expect(html.indexOf('id="hs-search"')).toBeLessThan(html.indexOf('<form class="search"'));
    expect(html.indexOf('id="hs-menu"')).toBeLessThan(html.indexOf('<nav class="site-nav"'));
    expect(html.indexOf('id="hs-menu"')).toBeLessThan(html.indexOf('<nav class="issuer-nav"'));
    // Below the sidebar width they are closed by default and open by checkbox; the sidebar shows them always.
    expect(withoutWideOnly(PAGE_CSS)).toContain('form.search, .site-nav, .issuer-nav { display: none; }');
    expect(PAGE_CSS).toContain('#hs-search:checked ~ form.search { display: flex; }');
    expect(PAGE_CSS).toContain('#hs-menu:checked ~ .site-nav, #hs-menu:checked ~ .issuer-nav { display: flex; }');
    const wide = mediaBlocks(PAGE_CSS).find((b) => b.query === '(min-width: 1024px)')!.body;
    expect(wide).toContain('.hs-btn { display: none; }');
    expect(wide).toContain('form.search, .site-nav, .issuer-nav { display: flex; }');
    expect(html).not.toMatch(/[⌕☰◐]/);
  });

  it('one column, tiles two per row, charts full width', () => {
    const body = narrow!.body;
    expect(body).toContain('.token-grid { grid-template-columns: minmax(0, 1fr); }');
    expect(body).toContain('.tiles, .token-main .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }');
    expect(PAGES['/t/NVDA']).toContain('<svg viewBox="0 0 720 220" width="100%"');
  });

  it('the token table keeps ticker, shares and 7 days; the other columns move into a details cell', () => {
    const html = PAGES['/robinhood/tokens']!;
    expect(html).toContain(
      '<th data-sort="ticker"><button type="button" class="sort-btn">Token <span class="sort-ind" aria-hidden="true">↕</span></button></th><th class="col-name">Name</th><th class="num col-shares" data-sort="shares"><button type="button" class="sort-btn">Shares <span class="sort-ind" aria-hidden="true">↕</span></button></th><th class="num col-usd" data-sort="usd" aria-sort="descending"><button type="button" class="sort-btn on">Value est. <span class="sort-ind" aria-hidden="true">↓</span></button></th><th class="num" data-sort="change"><button type="button" class="sort-btn">7 days <span class="sort-ind" aria-hidden="true">↕</span></button></th><th class="col-spark">30 days</th><th class="col-note">Note</th><th class="col-more"><span class="sr">Details</span></th>'
    );
    const row = html.slice(html.indexOf('<tr data-search="nvda'), html.indexOf('</tr>', html.indexOf('<tr data-search="nvda')));
    expect(row.match(/<td\b/g)!.length).toBe(8);
    expect(row).toContain('<td class="col-more"><details><summary aria-label="More about NVDA">⋯</summary><dl class="row-more"><dt>Name</dt>');
    expect(row).toContain('<dt>Value est.</dt><dd>');
    expect(row).toContain('<td class="num col-shares">123,456,789.12</td>');
    expect(row).not.toContain('<dt>Shares</dt>');
    expect(PAGE_CSS).toContain('#tokens .col-more { display: none; }');
    const body = narrow!.body;
    // Shares is the site's main figure, so it stays on a phone; the value estimate (missing for most tokens) moves into the details.
    expect(body).toContain('#tokens .col-name, #tokens .col-usd, #tokens .col-spark { display: none; }');
    expect(body).toContain('#tokens .col-more { display: table-cell; }');
    expect(body).toContain('#tokens .col-note { display: none; }');
    // a row with nothing wrong has no Note, in the table or in its details
    expect(row).toContain('<td class="col-note"></td>');
    expect(row).not.toContain('<dt>Note</dt>');
  });

  it('the movers fold to one column without bars, and the switches stay CSS-only', () => {
    const body = narrow!.body;
    expect(body).toContain('.mv-list { grid-template-columns: minmax(0, 1fr); }');
    expect(body).toContain('.mv-track { display: none; }');
    expect(PAGES['/robinhood/tokens']).toContain('<input class="sw-in" type="radio" name="tk-view" id="tv-table" checked>');
    expect(PAGES['/robinhood']).toContain('<input class="sw-in" type="radio" name="wk-view" id="wk-largest" checked>');
  });

  it('the token page: hero actions three across, tiles two across, events as stacked rows, look-alikes and verify methods one per row', () => {
    const body = narrow!.body;
    expect(body).toContain('.hero-actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); width: 100%; }');
    expect(body).toContain('.tiles, .token-main .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }');
    expect(body).toContain('table.ev thead { display: none; }');
    expect(body).toContain('table.ev tr { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 10px 0; border-bottom: 1px solid var(--border); }');
    expect(body).toContain('.look { grid-template-columns: minmax(0, 1fr); }');
    expect(body).toContain('.vm-tabs, .vm-body, .eq-row { grid-template-columns: minmax(0, 1fr); }');
    const html = PAGES['/t/NVDA'];
    for (const cls of ['hero-actions', 'tiles', 'ev', 'look', 'vm-tabs', 'vm-body', 'eq-row']) expect(html).toContain(`class="${cls}"`);
  });

  it('the full address, the commands and the citation break or scroll inside their own boxes', () => {
    expect(/\n\.addr-full \{([^}]*)\}/.exec(PAGE_CSS)![1]).toContain('overflow-wrap: anywhere');
    expect(/\n\.cite-box \{([^}]*)\}/.exec(PAGE_CSS)![1]).toContain('overflow-wrap: anywhere');
    expect(/\n\.toc \{([^}]*)\}/.exec(PAGE_CSS)![1]).toContain('overflow-x: auto');
    expect(/\n\.verify pre \{([^}]*)\}/.exec(PAGE_CSS)![1]).toContain('white-space: pre-wrap');
  });

  it('the CSS-only tabs: each radio shows its panel, keeps a visible focus ring, and needs no :has()', () => {
    for (const m of ['explorer', 'wallet', 'cli']) {
      expect(PAGE_CSS).toContain(`#vm-${m}:checked ~ .vm-body .vm-panel-${m} { display: block; }`);
      expect(PAGE_CSS).toContain(`#vm-${m}:focus-visible ~ .vm-tabs label[for="vm-${m}"]`);
    }
    expect(PAGE_CSS).toContain('#vt-cast:checked ~ .calls .cmd-curl, #vt-curl:checked ~ .calls .cmd-cast { display: none; }');
    expect(PAGE_CSS).not.toContain(':has(');
  });
});

