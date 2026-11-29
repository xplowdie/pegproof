import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import app from '../src/index.js';
import { FREEZE_WINDOW_END_MS } from '../../collector/src/market-week.js';
import { notPublishedReason, renderReportPage } from '../src/render/reports-page.js';
import type { WeeklyReportJson } from '../src/reads.js';

const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';

function payload(week: string, over: Record<string, unknown> = {}) {
  return {
    week,
    close_time: '2026-10-10T00:00:00.000Z',
    read_at_block: 81_500_000,
    read_at_time: '2026-10-10T01:05:00.000Z',
    frozen_at: '2026-10-10T01:10:00.000Z',
    ledger_complete: true,
    sentence: 'In the market week ending Friday 9 October 2026, the biggest rise in supply was VST +25.0% and the biggest fall MOD −8.0%.',
    aggregates: { total_usd: 5_000_000, priced_tokens: 35, measured_7d: 190, grew_7d: 40, shrank_7d: 120, flat_7d: 30, top_growing: [{ ticker: 'ADBE', change_7d_pct: 9 }], top_shrinking: [] },
    tokens: [
      {
        token_id: 1, ticker: 'ADBE', address: ADBE, state_as_of_block: 81_499_000, state_as_of_time: '2026-10-10T01:00:00.000Z',
        total_supply: '2000000000000000000000', treasury_balance: null, ui_multiplier: '1000000000000000000',
        ledger_as_of_block: 81_500_000, ledger_coverage_24h: 'complete', ledger_coverage_7d: 'complete', events_24h: 1, events_7d: 2, flags: [],
        figures: { ticker: 'ADBE', supply: 2000, price_usd: 400, price_updated_at: null, price_paused: false, usd: 800_000, change_7d_pct: 9, change_30d_pct: null },
      },
    ],
    ...over,
  };
}

async function seedReport(week: string, opts: { supersedes?: string; ledgerComplete?: boolean; over?: Record<string, unknown> } = {}) {
  const complete = opts.ledgerComplete ?? true;
  await env.DB.prepare('INSERT INTO public_weekly_reports (week, json, closing_block, ledger_complete, frozen_at, supersedes) VALUES (?, ?, 81500000, ?, ?, ?)')
    .bind(week, JSON.stringify(payload(week, { ledger_complete: complete, ...opts.over })), complete ? 1 : 0, '2026-10-10T01:10:00.000Z', opts.supersedes ?? null)
    .run();
}

describe('notPublishedReason', () => {
  const NOW = '2026-10-14T12:00:00.000Z'; // the last closed week is 2026-w41
  it('a week that has not closed yet', () => {
    expect(notPublishedReason('2026-w42', '2026-w41', NOW)).toContain('has not closed yet');
    expect(notPublishedReason('2026-w42', '2026-w41', NOW)).not.toContain('about an hour');
  });
  it('no report frozen at all', () => {
    expect(notPublishedReason('2026-w41', null, NOW)).toBe('No weekly report has been published yet.');
  });
  it('before reports began', () => {
    expect(notPublishedReason('2026-w40', '2026-w41', NOW)).toContain('Weekly reports begin with 2026-w41');
  });
  it('a week inside the series that was never frozen', () => {
    expect(notPublishedReason('2026-w40', '2026-w39', NOW)).toContain('did not freeze this week');
  });
  it('the week that has just closed, inside its freezing window, is not frozen yet, never "did not freeze"', () => {
    // 2026-w41 closed at 2026-10-10T00:00Z (Friday 20:00 ET); twelve hours later it may not be frozen yet
    const reason = notPublishedReason('2026-w41', '2026-w40', '2026-10-10T12:00:00.000Z');
    expect(reason).toContain('has not been frozen yet');
    expect(reason).not.toContain('did not freeze');
  });
  it('the freezing window is inclusive of its end, and one millisecond later the week was missed', () => {
    const end = new Date(Date.parse('2026-10-10T00:00:00.000Z') + FREEZE_WINDOW_END_MS);
    expect(notPublishedReason('2026-w41', '2026-w40', end.toISOString())).toContain('has not been frozen yet');
    const after = notPublishedReason('2026-w41', '2026-w40', new Date(end.getTime() + 1).toISOString());
    expect(after).toContain('did not freeze this week');
  });
  it('a correction of a week that has not closed yet', () => {
    expect(notPublishedReason('2026-w42-c1', '2026-w41', NOW)).toContain('has not closed yet');
  });
  it('a correction name that was never published', () => {
    expect(notPublishedReason('2026-w41-c5', '2026-w41', NOW)).toBe('No correction with this name has been published.');
  });
});

describe('GET /reports and /reports/{week}', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('the list: one statement, and an honest empty state', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/reports'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(
      '<p class="muted">No weekly report has been published yet. Reports are not changed once published; a correction is published as a new report.</p>'
    );
    expect(html).not.toContain('about an hour');
    expect(html).toContain('<a href="/reports" aria-current="page">Reports</a>'); // the nav link stays
    expect(counts.statements).toBe(1);
  });

  it('the list links every frozen week, newest first, reading about one row per week', async () => {
    await seedReport('2026-w41');
    await seedReport('2026-w42', { ledgerComplete: false });
    const { proxy, counts } = budgetDb(env.DB);
    const html = await (await app.fetch(new Request('https://x/reports'), { ...env, DB: proxy })).text();
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(2 * 2); // at most an index entry and a row per week
    expect(html.indexOf('/reports/2026-w42')).toBeLessThan(html.indexOf('/reports/2026-w41'));
    expect(html).toContain('incomplete');
  });

  it('a frozen report: one statement and at most 4 rows among ten frozen weeks; sentence, totals, movers, tokens, read-at, citation and CSV', async () => {
    // Ten weeks, so a scan of the table (rows read growing by one a week) would break the ceiling.
    for (let w = 32; w <= 41; w++) await seedReport(`2026-w${w}`);
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/reports/2026-w41'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(4);
    const html = await res.text();
    expect(html).toContain('Market week ending Friday 9 October 2026');
    expect(html).toContain('the biggest rise in supply was VST +25.0%');
    expect(html).toContain('≈ $5.00M');
    expect(html).toContain('<h2>Total value estimate</h2>');
    expect(html).toContain('<span class="muted">Chainlink prices, covering');
    expect(html).toContain('<th class="num">Value est.</th>');
    expect(html).not.toMatch(/≈ USD|estimate · Chainlink/);
    expect(html).toContain('<a href="/t/ADBE">ADBE</a> +9.0%');
    expect(html).toContain('2,000'); // shares
    expect(html).toContain('Figures read at block 81,500,000 (2026-10-10 01:05 UTC).');
    expect(html).toContain('pegproof, &quot;Weekly report 2026-w41: market week ending Friday 9 October 2026&quot;');
    expect(html).toContain('href="/reports/2026-w41.csv"');
    expect(html).not.toContain('ledger was incomplete');
  });

  it('a report with no priced token shows no dollar total, only that no on-chain price exists yet', async () => {
    const base = payload('2026-w41');
    await seedReport('2026-w41', { over: { aggregates: { ...base.aggregates, total_usd: 0, priced_tokens: 0 } } });
    const html = await (await app.fetch(new Request('https://x/reports/2026-w41'), env)).text();
    expect(html).toContain('<p class="muted">no on-chain price for any token yet</p>');
    expect(html).not.toContain('$0.00');
    expect(html).not.toMatch(/covers 0 of/);
  });

  it('a ticker link is URL-encoded, then HTML-escaped', () => {
    const base = payload('2026-w41');
    const token = { ...base.tokens[0], ticker: 'BRK/B&"' };
    const report = {
      ...base,
      aggregates: { ...base.aggregates, top_growing: [{ ticker: 'BRK/B&"', change_7d_pct: 9 }] },
      tokens: [token],
    } as unknown as WeeklyReportJson;
    const html = renderReportPage({ week: '2026-w41', frozen_at: base.frozen_at, ledger_complete: 1, supersedes: null, closing_block: 81_500_000, report }, []);
    // encodeURIComponent turns / & " into %2F %26 %22, so nothing is left for the HTML escape to change
    expect(html).toContain('<a href="/t/BRK%2FB%26%22">BRK/B&amp;&quot;</a>');
    expect(html).not.toContain('href="/t/BRK/B');
  });

  it('a report frozen with an incomplete ledger says so, and a correction is announced on the original', async () => {
    await seedReport('2026-w41', { ledgerComplete: false });
    await seedReport('2026-w41-c1', { supersedes: '2026-w41' });
    const html = await (await app.fetch(new Request('https://x/reports/2026-w41'), env)).text();
    expect(html).toContain('The ledger was incomplete for this week');
    expect(html).toContain('A correction of this report was published: <a href="/reports/2026-w41-c1">2026-w41-c1</a>');
    const corr = await (await app.fetch(new Request('https://x/reports/2026-w41-c1'), env)).text();
    expect(corr).toContain('This report corrects <a href="/reports/2026-w41">2026-w41</a>');
  });

  it('a well-formed week with no report answers 200 "Not published" with its reason; a malformed name is a 404', async () => {
    await seedReport('2026-w41');
    const future = await app.fetch(new Request('https://x/reports/2099-w01'), env);
    expect(future.status).toBe(200);
    expect(await future.text()).toContain('has not closed yet');
    const before = await app.fetch(new Request('https://x/reports/2026-w30'), env);
    expect(before.status).toBe(200);
    expect(await before.text()).toContain('Weekly reports begin with 2026-w41');
    expect((await app.fetch(new Request('https://x/reports/latest'), env)).status).toBe(404);
  });

  it('the CSV of a frozen report, and 404 for a missing one', async () => {
    await seedReport('2026-w41');
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/reports/2026-w41.csv'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(4);
    const lines = (await res.text()).trim().split('\r\n');
    expect(lines.length).toBe(2);
    expect(lines[1].startsWith('ADBE,')).toBe(true);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="pegproof-report-2026-w41.csv"');
    expect((await app.fetch(new Request('https://x/reports/2026-w30.csv'), env)).status).toBe(404);
  });

  it('the not-published branch and the CSV 404 each cost one statement and at most 4 rows', async () => {
    await seedReport('2026-w41');
    const a = budgetDb(env.DB);
    const page = await app.fetch(new Request('https://x/reports/2026-w30'), { ...env, DB: a.proxy });
    expect(page.status).toBe(200);
    expect(a.counts.statements).toBe(1);
    expect(a.counts.rowsRead).toBeLessThanOrEqual(4);
    const b = budgetDb(env.DB);
    const csv = await app.fetch(new Request('https://x/reports/2026-w30.csv'), { ...env, DB: b.proxy });
    expect(csv.status).toBe(404);
    expect(b.counts.statements).toBe(1);
    expect(b.counts.rowsRead).toBeLessThanOrEqual(4);
  });

  it('impossible names are a 404 and read nothing; 2026-w53 is a real week', async () => {
    for (const name of ['2026-w00', '2026-w54', '2027-w53', '2026-w41-c0', '2026-w00.csv', 'latest.csv']) {
      const { proxy, counts } = budgetDb(env.DB);
      const res = await app.fetch(new Request(`https://x/reports/${name}`), { ...env, DB: proxy });
      expect(res.status, name).toBe(404);
      expect(counts.statements, name).toBe(0);
    }
    const csv404 = await app.fetch(new Request('https://x/reports/2026-w54.csv'), env);
    expect(csv404.headers.get('Content-Type')).toContain('text/plain');
    expect((await app.fetch(new Request('https://x/reports/2026-w53'), env)).status).toBe(200);
  });
});

describe('reports — reading layout', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
  });

  it('the list, a report and a "not published" answer use the reading column; notices are verdict boxes', async () => {
    await seedReport('2026-w41', { ledgerComplete: false });
    await seedReport('2026-w41-c1', { supersedes: '2026-w41' });
    const list = await (await app.fetch(new Request('https://x/reports'), env)).text();
    expect(list).toContain('<main id="main" class="reading">');

    const page = await (await app.fetch(new Request('https://x/reports/2026-w41'), env)).text();
    expect(page).toContain('<main id="main" class="reading">');
    expect(page).toContain(
      '<section class="verdict ok"><p class="verdict-line">Frozen report</p><p>Market week ending Friday 9 October 2026 (20:00 ET). Frozen 2026-10-10 01:10 UTC; a frozen report is never edited.</p></section>'
    );
    expect(page).toContain('<section class="verdict warn"><p class="verdict-line">A correction was published</p><p>A correction of this report was published:');
    expect(page).toContain('<section class="verdict warn"><p class="verdict-line">Ledger incomplete when frozen</p><p>The ledger was incomplete for this week');
    expect(page).not.toContain('class="band');

    const none = await (await app.fetch(new Request('https://x/reports/2026-w30'), env)).text();
    expect(none).toContain('<main id="main" class="reading">');
    expect(none).toContain('<section class="verdict"><p class="verdict-line">Not published.</p><p>Weekly reports begin with 2026-w41');
  });
});
