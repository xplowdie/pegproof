import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { lastClosedWeek, freezeDecision, reportLead, maybeFreezeWeeklyReport, FREEZE_GRACE_MS, FREEZE_DEADLINE_MS, FREEZE_WINDOW_END_MS } from '../src/report-week.js';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';

describe('lastClosedWeek', () => {
  it('a Monday finds the previous Friday 20:00 ET (EDT, UTC-4)', () => {
    expect(lastClosedWeek('2026-10-05T13:00:00.000Z')).toEqual({ week: '2026-w40', closeIso: '2026-10-03T00:00:00.000Z' });
  });
  it('one minute before the close is still the week before', () => {
    expect(lastClosedWeek('2026-10-02T23:59:00.000Z').week).toBe('2026-w39');
  });
  it('exactly at the close is that week', () => {
    expect(lastClosedWeek('2026-10-03T00:00:00.000Z').week).toBe('2026-w40');
  });
  it('after the DST change the close is 01:00 UTC (EST, UTC-5)', () => {
    expect(lastClosedWeek('2026-11-09T12:00:00.000Z')).toEqual({ week: '2026-w45', closeIso: '2026-11-07T01:00:00.000Z' });
  });
  it('ISO week numbering at the year boundary', () => {
    // Friday 2027-01-01 belongs to ISO week 2026-w53
    expect(lastClosedWeek('2027-01-04T12:00:00.000Z').week).toBe('2026-w53');
  });
});

describe('lastClosedWeek on a holiday Friday', () => {
  it('Good Friday 2026-04-03: the week closes Thursday 20:00 EDT', () => {
    expect(lastClosedWeek('2026-04-06T12:00:00.000Z')).toEqual({ week: '2026-w14', closeIso: '2026-04-03T00:00:00.000Z' });
  });
  it('the holiday Friday morning is already after that close', () => {
    expect(lastClosedWeek('2026-04-03T12:00:00.000Z').week).toBe('2026-w14');
  });
  it('a normal Thursday evening is not a week close', () => {
    expect(lastClosedWeek('2026-10-02T02:00:00.000Z').week).toBe('2026-w39');
  });
});

describe('freezeDecision', () => {
  const close = '2026-10-03T00:00:00.000Z';
  const at = (ms: number) => new Date(Date.parse(close) + ms).toISOString();
  it('waits during the grace hour', () => {
    expect(freezeDecision(at(FREEZE_GRACE_MS - 1), close, true)).toEqual({ freeze: false });
  });
  it('freezes complete once the grace hour passed and coverage is complete', () => {
    expect(freezeDecision(at(FREEZE_GRACE_MS), close, true)).toEqual({ freeze: true, ledgerComplete: true });
  });
  it('keeps waiting for coverage until the deadline', () => {
    expect(freezeDecision(at(FREEZE_DEADLINE_MS - 1), close, false)).toEqual({ freeze: false });
  });
  it('freezes incomplete at the deadline', () => {
    expect(freezeDecision(at(FREEZE_DEADLINE_MS), close, false)).toEqual({ freeze: true, ledgerComplete: false });
  });
  it('still freezes just inside the window end', () => {
    expect(freezeDecision(at(FREEZE_WINDOW_END_MS), close, false)).toEqual({ freeze: true, ledgerComplete: false });
  });
  it('reports a missed window just outside the window end, complete or not', () => {
    expect(freezeDecision(at(FREEZE_WINDOW_END_MS + 1), close, false)).toEqual({ freeze: false, missed: true });
    expect(freezeDecision(at(FREEZE_WINDOW_END_MS + 1), close, true)).toEqual({ freeze: false, missed: true });
  });
});

describe('reportLead', () => {
  it('names the Friday in ET', () => {
    expect(reportLead('2026-10-03T00:00:00.000Z')).toBe('In the market week ending Friday 2 October 2026');
  });
});

describe('reportLead on a holiday week', () => {
  it('names the Thursday', () => {
    expect(reportLead('2026-04-03T00:00:00.000Z')).toBe('In the market week ending Thursday 2 April 2026');
  });
});

describe('maybeFreezeWeeklyReport', () => {
  beforeEach(async () => {
    for (const stmt of (schema as string).split(';').map((s: string) => s.trim()).filter(Boolean)) {
      await env.DB.exec(stmt.replace(/\s+/g, ' '));
    }
    await env.DB.exec('DELETE FROM public_weekly_reports');
    await env.DB.exec('DELETE FROM public_site_snapshot');
  });

  const site = (coverage: 'complete' | 'partial', tokenOverride: Record<string, unknown> = {}) =>
    JSON.stringify({
      as_of_time: '2026-10-03T01:30:00.000Z',
      as_of_block: 80000000,
      tokens: [
        { ticker: 'A', ledger_coverage_7d: coverage, state_as_of_time: '2026-10-03T01:20:00.000Z', ...tokenOverride, figures: { ticker: 'A', supply: 1, price_usd: null, price_updated_at: null, price_paused: false, usd: null, change_7d_pct: -10, change_30d_pct: null }, ...tokenOverride },
      ],
      aggregates: { total_usd: 0, priced_tokens: 0, measured_7d: 1, grew_7d: 0, shrank_7d: 1, flat_7d: 0, top_growing: [], top_shrinking: [{ ticker: 'A', change_7d_pct: -10 }] },
    });

  it('freezes once with the report lead, then never again', async () => {
    await env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(site('complete'), '2026-10-03T01:30:00.000Z', 80000000).run();
    expect(await maybeFreezeWeeklyReport(env.DB, '2026-10-03T01:30:00.000Z')).toEqual({ frozen: '2026-w40' });
    expect(await maybeFreezeWeeklyReport(env.DB, '2026-10-03T02:30:00.000Z')).toBeNull();
    const rows = (await env.DB.prepare('SELECT week, closing_block, ledger_complete, json FROM public_weekly_reports').all()).results as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].closing_block).toBe(80000000);
    expect(rows[0].ledger_complete).toBe(1);
    const stored = JSON.parse(rows[0].json);
    expect(stored.read_at_block).toBe(80000000);
    expect(stored.read_at_time).toBe('2026-10-03T01:30:00.000Z');
    expect(stored.frozen_at).toBe('2026-10-03T01:30:00.000Z');
    expect(JSON.parse(rows[0].json).sentence).toBe(
      'In the market week ending Friday 2 October 2026, the biggest fall in supply was A −10.0%.'
    );
  });

  it('does not freeze a snapshot built before the close', async () => {
    await env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(site('complete'), '2026-10-03T01:30:00.000Z', 80000000).run();
    await env.DB.exec("UPDATE public_site_snapshot SET json = REPLACE(json, '2026-10-03T01:30:00.000Z', '2026-10-02T23:30:00.000Z')");
    expect(await maybeFreezeWeeklyReport(env.DB, '2026-10-03T02:30:00.000Z')).toEqual({ skipped: '2026-w40', reason: 'snapshot-before-close' });
    const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM public_weekly_reports').first()) as { n: number };
    expect(n.n).toBe(0);
  });

  const insertSite = (json: string) =>
    env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(json, '2026-10-03T01:30:00.000Z', 80000000).run();
  const reportCount = async () => ((await env.DB.prepare('SELECT COUNT(*) AS n FROM public_weekly_reports').first()) as { n: number }).n;

  it('60h after the close: not frozen, missed-window, nothing inserted', async () => {
    await insertSite(site('complete'));
    expect(await maybeFreezeWeeklyReport(env.DB, '2026-10-05T12:00:00.000Z')).toEqual({ skipped: '2026-w40', reason: 'missed-window' });
    expect(await reportCount()).toBe(0);
  });

  it('a token row read before the close blocks the freeze even at the deadline', async () => {
    await insertSite(site('partial', { state_as_of_time: '2026-10-02T23:00:00.000Z' }));
    expect(await maybeFreezeWeeklyReport(env.DB, '2026-10-04T16:00:00.000Z')).toEqual({ skipped: '2026-w40', reason: 'rows-before-close' });
    expect(await reportCount()).toBe(0);
  });

  it('a token row without figures blocks the freeze', async () => {
    await insertSite(site('complete', { figures: undefined }));
    expect(await maybeFreezeWeeklyReport(env.DB, '2026-10-03T02:30:00.000Z')).toEqual({ skipped: '2026-w40', reason: 'rows-before-close' });
    expect(await reportCount()).toBe(0);
  });

  it('does nothing without a site snapshot', async () => {
    expect(await maybeFreezeWeeklyReport(env.DB, '2026-10-03T01:30:00.000Z')).toBeNull();
  });

  it('no UPDATE statement against public_weekly_reports exists in the source', async () => {
    // @ts-ignore - raw source import
    const src = (await import('../src/report-week.ts?raw')).default as string;
    expect(src).not.toMatch(/UPDATE\s+public_weekly_reports/i);
    expect(src).not.toMatch(/DELETE\s+FROM\s+public_weekly_reports/i);
  });
});
