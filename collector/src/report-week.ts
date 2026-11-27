import { supplySentence, type SiteAggregates } from './site-aggregates.js';
import { FREEZE_DEADLINE_MS, FREEZE_GRACE_MS, FREEZE_WINDOW_END_MS, lastClosedWeek, weekEndingLabel } from './market-week.js';

export { FREEZE_DEADLINE_MS, FREEZE_GRACE_MS, FREEZE_WINDOW_END_MS, lastClosedWeek } from './market-week.js';
export type { ClosedWeek } from './market-week.js';

/**
 * Weekly reports: the citable, never-edited version of the homepage. The week calendar lives in
 * market-week.ts.
 */

export type FreezeDecision = { freeze: false; missed?: true } | { freeze: true; ledgerComplete: boolean };

/**
 * Not before the grace hour, complete coverage freezes at once, incomplete coverage waits for the
 * deadline. Past the window end the week is never frozen: a collector that was not running (or
 * not yet migrated) during the window must not publish a late snapshot as that week's market.
 */
export function freezeDecision(nowIso: string, closeIso: string, allCoverageComplete: boolean): FreezeDecision {
  const since = Date.parse(nowIso) - Date.parse(closeIso);
  if (since > FREEZE_WINDOW_END_MS) return { freeze: false, missed: true };
  if (since < FREEZE_GRACE_MS) return { freeze: false };
  if (allCoverageComplete) return { freeze: true, ledgerComplete: true };
  if (since >= FREEZE_DEADLINE_MS) return { freeze: true, ledgerComplete: false };
  return { freeze: false };
}

export function reportLead(closeIso: string): string {
  return `In the market week ending ${weekEndingLabel(closeIso)}`;
}

interface SiteSnapshotJson {
  as_of_time: string;
  as_of_block: number;
  tokens: { ledger_coverage_7d: string; state_as_of_time?: string | null; figures?: unknown }[];
  aggregates?: SiteAggregates;
}

/**
 * Freezes last week's report once, when freezeDecision says so. Returns the week frozen, the week
 * skipped for good (or because its rows predate the close) with the reason, or null when there is
 * nothing to do. INSERT OR IGNORE plus the primary key make a second freeze of the same week a no-op,
 * and this module has no statement that changes or removes a stored report.
 */
export type FreezeOutcome =
  | { frozen: string }
  | { skipped: string; reason: 'missed-window' | 'snapshot-before-close' | 'rows-before-close' }
  | null;

export async function maybeFreezeWeeklyReport(db: D1Database, nowIso: string): Promise<FreezeOutcome> {
  const { week, closeIso } = lastClosedWeek(nowIso);
  const existing = await db.prepare('SELECT 1 AS x FROM public_weekly_reports WHERE week = ?').bind(week).first();
  if (existing) return null;
  const siteRow = await db.prepare('SELECT json FROM public_site_snapshot WHERE id = 1').first<{ json: string }>();
  if (!siteRow) return null;
  const site = JSON.parse(siteRow.json) as SiteSnapshotJson;
  if (!site.aggregates) return null;
  const allComplete = site.tokens.every((t) => t.ledger_coverage_7d === 'complete');
  const decision = freezeDecision(nowIso, closeIso, allComplete);
  if (!decision.freeze) return decision.missed ? { skipped: week, reason: 'missed-window' } : null;
  // The frozen figures are the snapshot's own: never freeze one, or rows, read before the close.
  if (site.as_of_time < closeIso) return { skipped: week, reason: 'snapshot-before-close' };
  if (site.tokens.some((t) => !t.figures || (t.state_as_of_time != null && t.state_as_of_time < closeIso))) {
    return { skipped: week, reason: 'rows-before-close' };
  }
  const report = {
    week,
    close_time: closeIso,
    read_at_block: site.as_of_block,
    read_at_time: site.as_of_time,
    frozen_at: nowIso,
    ledger_complete: decision.ledgerComplete,
    sentence: supplySentence(site.aggregates, reportLead(closeIso)),
    aggregates: site.aggregates,
    tokens: site.tokens,
  };
  await db
    .prepare(
      `INSERT OR IGNORE INTO public_weekly_reports (week, json, closing_block, ledger_complete, frozen_at, supersedes)
         VALUES (?, ?, ?, ?, ?, NULL)`
    )
    .bind(week, JSON.stringify(report), site.as_of_block, decision.ledgerComplete ? 1 : 0, nowIso)
    .run();
  return { frozen: week };
}
