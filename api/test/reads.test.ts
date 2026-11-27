import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import { readSnapshotAtOrBefore, readTokenPageSummary, readTokenSeries, readHomeExtras, readReportList, readReport } from '../src/reads.js';

const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';

async function seedAdbe() {
  await env.DB.prepare(
    "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'ADBE', 18, 'treasury', '[]')"
  ).bind(ADBE).run();
  await env.DB.prepare(
    `INSERT INTO public_token_summary (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, ui_multiplier,
       price_answer, price_decimals, price_updated_at, price_paused, issues_7d, net_supply_7d, updated_at)
     VALUES (1, 'ADBE', ?, 100, '2026-10-06T00:00:00.000Z', '5000', '1000000000000000000', '40000000000', 8, 1791206126, 0, 3, '-7', '2026-10-06T00:00:00.000Z')`
  ).bind(ADBE).run();
}

async function seedReport(week: string, supersedes: string | null = null) {
  const json = JSON.stringify({ week, close_time: '2026-10-10T00:00:00.000Z', read_at_block: 1, read_at_time: 't', frozen_at: 'f', ledger_complete: true, sentence: 's', aggregates: {}, tokens: [] });
  await env.DB.prepare(
    'INSERT INTO public_weekly_reports (week, json, closing_block, ledger_complete, frozen_at, supersedes) VALUES (?, ?, 1, 1, ?, ?)'
  ).bind(week, json, `frozen-${week}`, supersedes).run();
}

describe('page reads', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
    await seedAdbe();
  });

  it('readTokenPageSummary: one statement; price, activity and proof columns; null proof before any check', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const row = await readTokenPageSummary(proxy, ADBE);
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(4);
    expect(row).toMatchObject({ token_id: 1, price_answer: '40000000000', price_decimals: 8, price_paused: 0, issues_7d: 3, net_supply_7d: '-7' });
    expect(row?.history_status).toBeNull();

    await env.DB.prepare(
      "INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES (1, 100, '4000', '5000', '-1000', 'mismatch', 'c')"
    ).run();
    expect(await readTokenPageSummary(env.DB, ADBE)).toMatchObject({ history_status: 'mismatch', history_diff: '-1000', history_checked_at: 'c', history_snap_block: 100 });
    expect(await readTokenPageSummary(env.DB, '0x0000000000000000000000000000000000000001')).toBeNull();
  });

  it('readTokenSeries: one statement, parsed JSON or null', async () => {
    const series = { token_id: 1, built_day: '2026-10-06', multiplier_from: null, points: [['2026-10-05', 99, '5000', 0, null]], gaps: [] };
    await env.DB.prepare("INSERT INTO public_token_series (token_id, json, built_day) VALUES (1, ?, '2026-10-06')").bind(JSON.stringify(series)).run();
    const { proxy, counts } = budgetDb(env.DB);
    expect(await readTokenSeries(proxy, 1)).toEqual(series);
    expect(counts.statements).toBe(1);
    // measured 1
    expect(counts.rowsRead).toBeLessThanOrEqual(2);
    expect(await readTokenSeries(env.DB, 2)).toBeNull();
  });

  it('readHomeExtras: one statement and always an answer, with or without rows', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    expect(await readHomeExtras(proxy)).toEqual({ siteSeries: null, latestWeek: null });
    expect(counts.statements).toBe(1);
    await seedReport('2026-w41');
    await seedReport('2026-w42');
    await env.DB.prepare("INSERT INTO public_site_series (id, json, built_day) VALUES (1, ?, '2026-10-06')")
      .bind(JSON.stringify({ built_day: '2026-10-06', sparklines: {}, total_usd: [] })).run();
    const budget = budgetDb(env.DB);
    const extras = await readHomeExtras(budget.proxy);
    expect(extras.latestWeek).toBe('2026-w42');
    expect(extras.siteSeries?.built_day).toBe('2026-10-06');
    expect(budget.counts.rowsRead).toBeLessThanOrEqual(4);
  });

  it('readHomeExtras: latestWeek is never a correction key', async () => {
    await seedReport('2026-w41');
    await seedReport('2026-w42');
    await seedReport('2026-w42-c1', '2026-w42');
    const { proxy, counts } = budgetDb(env.DB);
    expect((await readHomeExtras(proxy)).latestWeek).toBe('2026-w42');
    expect(counts.statements).toBe(1);
    expect(counts.rowsRead).toBeLessThanOrEqual(6);
  });

  it('rows read stay flat across many weeks: no scan of the reports table', async () => {
    for (let w = 1; w <= 20; w++) await seedReport(`2026-w${String(w).padStart(2, '0')}`);
    await seedReport('2026-w10-c1', '2026-w10');
    const one = budgetDb(env.DB);
    const { rows } = await readReport(one.proxy, '2026-w10');
    expect(rows.map((r) => r.week).sort()).toEqual(['2026-w10', '2026-w10-c1']);
    // measured 3 over 21 reports: a scan would read 21 or more
    expect(one.counts.rowsRead).toBeLessThanOrEqual(5);
    const home = budgetDb(env.DB);
    expect((await readHomeExtras(home.proxy)).latestWeek).toBe('2026-w20');
    // measured 2 over 21 reports
    expect(home.counts.rowsRead).toBeLessThanOrEqual(4);
    const list = budgetDb(env.DB);
    expect(await readReportList(list.proxy)).toHaveLength(21);
    // measured 21: one row per report
    expect(list.counts.rowsRead).toBeLessThanOrEqual(42);
  });

  it('readReportList and readReport: one statement each; a report comes with its corrections and the first week', async () => {
    await seedReport('2026-w41');
    await seedReport('2026-w42');
    await seedReport('2026-w41-c1', '2026-w41');
    const list = budgetDb(env.DB);
    expect((await readReportList(list.proxy)).map((r) => r.week)).toEqual(['2026-w42', '2026-w41-c1', '2026-w41']);
    expect(list.counts.statements).toBe(1);

    const one = budgetDb(env.DB);
    const { firstWeek, rows } = await readReport(one.proxy, '2026-w41');
    expect(one.counts.statements).toBe(1);
    expect(firstWeek).toBe('2026-w41');
    expect(rows.map((r) => r.week).sort()).toEqual(['2026-w41', '2026-w41-c1']);
    expect(rows.find((r) => r.week === '2026-w41')?.report.week).toBe('2026-w41');

    expect(await readReport(env.DB, '2026-w50')).toEqual({ firstWeek: '2026-w41', rows: [] });
  });

  it('readReport on an empty table still answers, with no first week', async () => {
    expect(await readReport(env.DB, '2026-w41')).toEqual({ firstWeek: null, rows: [] });
  });

  it('readSnapshotAtOrBefore: two snapshots on one block answer with the later row (a rebaseline baseline wins over the ordinary row)', async () => {
    const ins = (supply: string, baseline: number) =>
      env.DB.prepare(
        "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, is_baseline, finalized) VALUES (1, '2026-10-06T00:00:00.000Z', 500, '0xaa', ?, ?, 1)"
      ).bind(supply, baseline).run();
    await ins('100', 0);
    await ins('200', 1);
    expect((await readSnapshotAtOrBefore(env.DB, 1, 500))?.total_supply).toBe('200');
    expect((await readSnapshotAtOrBefore(env.DB, 1, 499))).toBeNull();
  });
});
