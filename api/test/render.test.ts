import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import app from '../src/index.js';
import { renderLineChart, gapBands, renderSparkline, chartDataIsland, toIsland, chartLeftPad } from '../src/render/chart.js';
import { formatCompact, formatAmount, plainUnits, formatUsd, formatPct, formatAge, sharesRaw, renderCite, usdParts, changeCell } from '../src/render/format.js';
import { toCsv, seriesCsv, tokensCsv } from '../src/render/csv.js';
import { formatUtc, possessive, renderLayout } from '../src/render/layout.js';
import { CHART_SCRIPT, UPLOT_JS_SRI } from '../src/render/chart-assets.js';
import { PAGE_CSS } from '../src/render/styles.js';

const DAY = 86_400_000;
const pts = (ys: (number | null)[]) => ys.map((y, i) => ({ x: Date.UTC(2026, 6, 1) + i * DAY, y }));

describe('renderLineChart', () => {
  it('draws a missing value as a break in the line, never a bridge across it', () => {
    const svg = renderLineChart({ id: 's', title: 'Shares', points: pts([1, 2, null, 4, 5]), formatY: String });
    const d = /<path class="line" d="([^"]+)"/.exec(svg)![1];
    expect(d.match(/M/g)!.length).toBe(2);
  });

  it('hatches a gap band and marks the figure so the enhancement keeps the SVG', () => {
    const svg = renderLineChart({ id: 's', title: 'Shares', points: pts([1, 2, 3]), bands: [{ from: Date.UTC(2026, 6, 1), to: Date.UTC(2026, 6, 2) }], formatY: String });
    expect(svg).toContain('class="gap"');
    expect(svg).toContain('data-has-gaps="1"');
    expect(svg).toContain('fill="url(#hatch-s)"');
  });

  it('says there is not enough history rather than drawing one point', () => {
    expect(renderLineChart({ id: 's', title: 'Shares', points: pts([1]), formatY: String })).toContain('Not enough history');
  });

  it('sizes the left padding from the longest tick label, so no label is clipped', () => {
    expect(chartLeftPad(['82k'])).toBeLessThan(chartLeftPad(['$366.20M']));
    expect(chartLeftPad(['$366.20M'])).toBeLessThan(chartLeftPad(['1,291,797.0712']));
    // each label fits between the SVG's left edge and the tick gap, at 11 px digits
    for (const l of ['$366.20M', '1,291,797']) expect(chartLeftPad([l])).toBeGreaterThanOrEqual(l.length * 6.6 + 8);
    const leftOf = (svg: string) => Number(/<line class="grid" x1="([\d.]+)"/.exec(svg)![1]);
    const short = renderLineChart({ id: 's', title: 'S', points: pts([1, 2]), formatY: () => '1' });
    const long = renderLineChart({ id: 's', title: 'S', points: pts([1, 2]), formatY: (v) => `1,291,797.${v}` });
    expect(leftOf(long)).toBeGreaterThan(leftOf(short));
    expect(/<text class="tick" x="([\d.]+)"/.exec(long)![1]).toBe(String(leftOf(long) - 6));
  });

  it('escapes its title', () => {
    expect(renderLineChart({ id: 's', title: '<b>x</b>', points: pts([1, 2]), formatY: String })).not.toContain('<b>');
  });
});

describe('gapBands', () => {
  it('spans from the last point at or before the gap to the first point at or after it', () => {
    const points = [
      { x: 1, block: 100 },
      { x: 2, block: 200 },
      { x: 3, block: 300 },
    ];
    expect(gapBands(points, [[150, 250]])).toEqual([{ from: 1, to: 3 }]);
    expect(gapBands(points, [[400, 500]])).toEqual([]);
  });
});

describe('possessive', () => {
  it("adds 's, or only the apostrophe after a final s", () => {
    expect(possessive('Robinhood')).toBe("Robinhood's");
    expect(possessive('Ondo Global Markets')).toBe("Ondo Global Markets'");
    expect(possessive('xStocks')).toBe("xStocks'");
  });
});

describe('renderSparkline and the data island', () => {
  it('needs two values', () => {
    expect(renderSparkline([1])).toContain('—');
    expect(renderSparkline([1, 2, 3])).toContain('<svg class="spark"');
  });

  // /robinhood draws 205 of them twice (the row and its phone fold): one x per value, y to one
  // decimal, implicit line-tos; the box stretches to 80 px and the line keeps its width.
  it('draws compactly, a new pen after a gap', () => {
    expect(renderSparkline([0, 10, 5, null, 2, 4])).toBe('<svg class="spark" viewBox="0 0 5 20" preserveAspectRatio="none" width="80" height="20" aria-hidden="true"><path d="M0 20 1 0 2 10M4 16 5 12"/></svg>');
    expect(renderSparkline([3, 3])).toContain('<path d="M0 10 1 10"/>');
    expect(renderSparkline([0, 1, 3])).toContain('<path d="M0 20 1 13.3 2 0"/>');
  });

  it('cannot be closed early by a value containing a closing script tag', () => {
    const html = chartDataIsland({ a: { label: '</script><script>alert(1)</script>', x: [1], y: [1] } });
    expect(html.match(/<\/script>/g)!.length).toBe(1);
    expect(toIsland('S', pts([1, null]))).toEqual({ label: 'S', x: [Date.UTC(2026, 6, 1) / 1000, Date.UTC(2026, 6, 2) / 1000], y: [1, null] });
  });
});

describe('formatting', () => {
  it('formats bigint amounts exactly, rounding toward zero', () => {
    expect(formatAmount('246913578000000000000000000', 18)).toBe('246,913,578');
    expect(formatAmount(-5_123_456_000_000_000_000n, 18, 6)).toBe('−5.123456');
    expect(formatAmount('1239', 3)).toBe('1.23');
    expect(plainUnits(1_500_000_000_000_000_000n, 18)).toBe('1.5');
  });

  it('computes shares from the multiplier, and falls back to token supply without one', () => {
    expect(sharesRaw('1000', '2000000000000000000')).toBe(2000n);
    expect(sharesRaw('1000', null)).toBe(1000n);
  });

  it('formats USD, percent and age', () => {
    expect(formatUsd(1_234_567)).toBe('$1.23M');
    expect(formatUsd(12.3)).toBe('$12.30');
    expect(formatPct(null)).toBe('—');
    expect(formatPct(-3.04)).toBe('−3.0%');
    expect(formatPct(1.26)).toBe('+1.3%');
    const now = new Date('2026-10-06T12:00:00.000Z');
    expect(formatAge('2026-10-06T11:48:00.000Z', now)).toBe('12 min ago');
    expect(formatAge('2026-10-06T09:00:00.000Z', now)).toBe('3 h ago');
  });

  it('states a missing figure instead of inventing one', () => {
    expect(changeCell(null, false)).toContain('not enough history');
    expect(changeCell(5, true)).not.toContain('%');
    expect(usdParts(undefined).figure).toContain('—');
    const f = { ticker: 'X', supply: 1, price_usd: null, price_updated_at: null, price_paused: false, usd: null, change_7d_pct: null, change_30d_pct: null };
    expect(usdParts(f).note).toBe('no on-chain price');
    expect(usdParts({ ...f, price_usd: 2, price_paused: true }).note).toBe('price paused (corporate action)');
    const priced = usdParts({ ...f, price_usd: 2, usd: 2000, price_updated_at: 1791206126 });
    expect(priced.figure).toBe('≈ $2.0k');
    expect(priced.note).toBe('Chainlink, as of 2026-10-05 13:15 UTC'); // the label already says estimate
    const zero = usdParts({ ...f, supply: 0, price_usd: 2, usd: 0 });
    expect(zero.figure).toContain('no supply outstanding');
    expect(zero.figure + zero.note).not.toContain('$0');
  });

  it('colours a rise and a fall, never a flat change', () => {
    expect(changeCell(1.26, false)).toBe('<span class="up">+1.3%</span>');
    expect(changeCell(-3.04, false)).toBe('<span class="down">−3.0%</span>');
    expect(changeCell(0.04, false)).toBe('0.0%');
  });

  it('chart notes are small, muted print', () => {
    expect(PAGE_CSS).toContain('.chart-note { margin: 8px 0 0; font-size: 12px; line-height: 1.45; color: var(--muted); }');
  });

  it('renders a copyable citation, escaped', () => {
    const html = renderCite('pegproof, "A & B"', '/x.csv');
    expect(html).toContain('data-copy="pegproof, &quot;A &amp; B&quot;"');
    expect(html).toContain('href="/x.csv"');
  });
});

describe('csv', () => {
  it('quotes cells that need it and ends every line with CRLF', () => {
    expect(toCsv([['a', 'b,c', 'd"e', null, 1]])).toBe('a,"b,c","d""e",,1\r\n');
    expect(seriesCsv(null)).toBe('day,block,token_supply_raw,shares,usd_estimate\r\n');
  });
});

describe('layout', () => {
  it('the footer dates the page only when there is something to date, in one format', () => {
    const none = renderLayout('t', '<p>x</p>', {});
    expect(none).not.toContain('as of');
    expect(none).toContain('CC-BY-4.0</a></nav></footer>');
    const dated = renderLayout('t', '<p>x</p>', { asOf: { block: 83_210_978, time: '2026-10-08T09:50:49.000Z' } });
    expect(dated).toContain('</nav>as of block 83,210,978 at 2026-10-08 09:50 UTC</footer>');
    expect(renderLayout('t', '<p>x</p>', { asOf: { block: 5, time: null } })).toContain('</nav>as of block 5</footer>');
  });

  // Two tokens named after pegproof were launched by others; the site says, on every page, that it has none.
  it('every page says pegproof has no token, above the footer links', () => {
    const html = renderLayout('t', '<p>x</p>', {});
    expect(html).toContain('<footer><p class="footer-note">pegproof has no token. Any token that uses the name is not ours.</p><nav class="link-row">');
    expect(PAGE_CSS).toContain('.footer-note { margin: 0 0 6px; }');
  });

  it('one reader-facing timestamp form, and footer links spaced by CSS, not a glyph', () => {
    expect(formatUtc('2026-10-08T12:31:48.697Z')).toBe('2026-10-08 12:31 UTC');
    expect(formatUtc(1791206126 * 1000)).toBe('2026-10-05 13:15 UTC');
    const html = renderLayout('t', '<p>x</p>', {});
    expect(html).toContain('<nav class="link-row"><a href="/methodology">Methodology</a><a href="/docs">API docs</a>');
    expect(PAGE_CSS).toContain('.link-row { display: flex; flex-wrap: wrap; gap: 4px 18px; }');
  });

  it('a reading page gets the narrow column; other pages do not', () => {
    expect(renderLayout('t', '<p>x</p>', {})).toContain('<main id="main">\n');
    expect(renderLayout('t', '<p>x</p>', { reading: true })).toContain('<main id="main" class="reading">\n');
    expect(PAGE_CSS).toContain('main.reading { max-width: 760px; }');
    expect(PAGE_CSS).toContain(
      ":where(main.reading) :where(p, li, blockquote) { max-width: 68ch; font-family: 'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 17.5px; line-height: 1.6; }"
    );
  });
  it('has the sidebar (brand, ticker search, section links, theme toggle), the footer links, and loads uPlot only on chart pages', () => {
    const plain = renderLayout('t', '<p>x</p>', {});
    expect(plain).toContain('<a class="brand" href="/"><span class="brand-name">pegproof</span>');
    expect(plain).toContain('<form class="search" action="/search" method="get"');
    expect(plain).toContain('<nav class="site-nav" aria-label="Site"><a href="/">Overview</a><a href="/compare">Stocks</a><a href="/events">Events</a><a href="/reports">Reports</a><a href="/methodology#verifying-independently">Verify it yourself</a><a href="/methodology">How we check</a><a href="/docs">API and MCP</a></nav>');
    expect(plain).toContain('<button id="theme-toggle" class="theme-toggle" type="button" hidden aria-pressed="false">Dark theme</button>');
    for (const href of ['/methodology', '/docs', '/status', 'https://github.com/xplowdie/rwa-registry', 'https://creativecommons.org/licenses/by/4.0/']) {
      expect(plain).toContain(`href="${href}"`);
    }
    expect(plain).not.toContain('uPlot');
    const charted = renderLayout('t', '<p>x</p>', { charts: true });
    expect(charted).toContain(`integrity="${UPLOT_JS_SRI}"`);
    expect(charted).toContain('/vendor/uplot-1.6.32/uPlot.iife.min.js');
  });

  it('the uPlot chart has no legend readout and is sized from its own figure, again on resize', () => {
    expect(CHART_SCRIPT).toContain('legend: { show: false }');
    expect(CHART_SCRIPT).toContain('width: plotWidth(c.fig)');
    expect(CHART_SCRIPT).not.toContain('c.host.clientWidth');
    expect(CHART_SCRIPT).toContain("window.addEventListener('resize'");
    expect(CHART_SCRIPT).toContain('c.plot.setSize(');
  });

  it('the chart enhancement takes its colours from the CSS tokens and redraws when the theme changes', () => {
    expect(CHART_SCRIPT).toContain('getPropertyValue(name)');
    expect(CHART_SCRIPT).toContain("token(c.fig, '--muted')");
    expect(CHART_SCRIPT).toContain("token(c.fig, '--border')");
    expect(CHART_SCRIPT).toContain("document.addEventListener('pegproof-theme', redrawAll)");
    expect(CHART_SCRIPT).toContain("matchMedia('(prefers-color-scheme: dark)')");
  });

  it('the uPlot y axis is sized from its widest label and offers only the ranges the series covers', () => {
    expect(CHART_SCRIPT).toContain('size: axisSize');
    expect(CHART_SCRIPT).toContain('function axisSize(u, values)');
    expect(CHART_SCRIPT).toContain('rangeChoices(c.d.x)');
    expect(CHART_SCRIPT).toContain('values: function (u, vals) { return tickLabels(vals, usd); }');
    expect(CHART_SCRIPT).toContain('function tickLabels(vals, usd)');
  });

  it('the uPlot time axis labels whole UTC days as YYYY-MM-DD, never a locale date', () => {
    expect(CHART_SCRIPT).toContain('axes: [xAxis(c), yAxis(c)]');
    expect(CHART_SCRIPT).toContain('new Date(v * 1000).toISOString().slice(0, 10)');
    expect(CHART_SCRIPT).toContain('incrs: DAY_INCRS');
  });
});

describe('GET /search', () => {
  beforeEach(async () => applySchema(env.DB));

  it('redirects a ticker to its stock page with no D1 read', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/search?q=%20nvda%20'), { ...env, DB: proxy });
    expect(res.status).toBe(302);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Location')).toBe('/t/NVDA');
    expect(counts.statements).toBe(0);
    expect(counts.rowsRead).toBe(0);
  });

  it('never answers two different searches from one cache entry (the cache key drops the query)', async () => {
    const a = await app.fetch(new Request('https://x/search?q=ADBE'), env);
    const b = await app.fetch(new Request('https://x/search?q=NVDA'), env);
    expect(a.headers.get('Location')).toBe('/t/ADBE');
    expect(b.headers.get('Location')).toBe('/t/NVDA');
  });

  it('an empty search goes home', async () => {
    expect((await app.fetch(new Request('https://x/search?q='), env)).headers.get('Location')).toBe('/');
  });
});

describe('gaps, non-finite input, rung rounding and CSV text cells', () => {
  it('breaks the line across a ledger gap band', () => {
    const p = pts([1, 2, 3, 4]);
    const svg = renderLineChart({ id: 's', title: 'S', points: p, bands: [{ from: p[1].x, to: p[2].x }], formatY: String });
    const d = /<path class="line" d="([^"]+)"/.exec(svg)![1];
    expect(d.match(/M/g)!.length).toBe(2);
    expect(d.split('M').filter(Boolean).map((seg) => seg.split('L').length)).toEqual([2, 2]);
  });

  it('drops non-finite values from the scale and the path', () => {
    const svg = renderLineChart({ id: 's', title: 'S', points: pts([1, Infinity, 3, NaN, 5]), formatY: String });
    expect(svg).not.toContain('NaN');
    expect(svg).not.toContain('Infinity');
    expect(/<path class="line" d="([^"]+)"/.exec(svg)![1].match(/M/g)!.length).toBe(3);
  });

  it('formats non-finite numbers as a dash', () => {
    for (const v of [NaN, Infinity, -Infinity]) {
      expect(formatUsd(v)).toBe('—');
      expect(formatCompact(v)).toBe('—');
      expect(formatPct(v)).toBe('—');
    }
  });

  it('picks the rung after rounding', () => {
    expect(formatUsd(999.996)).toBe('$1.0k');
    expect(formatUsd(999_960)).toBe('$1.00M');
    expect(formatUsd(999_999_999)).toBe('$1.00B');
    expect(formatUsd(999.5)).toBe('$999.50');
    expect(formatCompact(999.6)).toBe('1.0k');
  });

  it('neutralises formula-looking text cells but not numerals', () => {
    expect(toCsv([['=1+1']])).toBe("'=1+1\r\n");
    expect(toCsv([['-12.5', -3, '+x', '@a']])).toBe("-12.5,-3,'+x,'@a\r\n");
    const csv = tokensCsv([{ ticker: '=EVIL()', address: '0xabc', total_supply: '1000', ui_multiplier: null, state_as_of_block: 5, state_as_of_time: null } as never]);
    expect(csv.split('\r\n')[1].startsWith("'=EVIL(),")).toBe(true);
  });
});
