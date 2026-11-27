import { INTEGRITY } from './incident-types.js';

/**
 * The public /status page's daily rows (public_status_daily, see schema.sql). Written at the end of
 * every tick, after its `ticks` row, in one batch of two statements:
 *
 *   1. the tick counters of the tick's UTC day, incremented: one more tick, one more ok tick when
 *      `ticks.ok` was 1, one more tick that could not finish when it went through
 *      `recordTickFailure`;
 *   2. the incident columns of the last STATUS_INCIDENT_WINDOW_DAYS days, recounted from the
 *      integrity incidents (never collector read errors) through idx_incidents_type_id, so an
 *      incident resolved days later shows on the day it was opened. A day whose counts did not
 *      change is not rewritten.
 *
 * The backfill in migrations/2026-10-status-and-multipliers.sql computes the same columns from
 * `ticks` and `integrity_incidents` for every recorded day (test/status-daily.test.ts holds the two
 * to the same result). Never throws: without the table (migration not applied yet) the write fails,
 * is logged, and the tick carries on.
 */

/** How many days, today included, the incident columns are recounted for on each tick. */
export const STATUS_INCIDENT_WINDOW_DAYS = 30;

/** ok: `ticks.ok` = 1. not-ok: the tick ran to its end with `ticks.ok` = 0 (a stalled or skipped
 * ingest). incomplete: the tick could not finish (`recordTickFailure`). */
export type TickOutcome = 'ok' | 'not-ok' | 'incomplete';

export async function recordTickStatus(
  db: D1Database,
  nowIso: string,
  outcome: TickOutcome,
  log: (line: string) => void = (line) => console.warn(line)
): Promise<void> {
  try {
    const day = nowIso.slice(0, 10);
    const windowStart = new Date(Date.parse(`${day}T00:00:00.000Z`) - (STATUS_INCIDENT_WINDOW_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
    await db.batch([
      db
        .prepare(
          `INSERT INTO public_status_daily (day, ticks_total, ticks_ok, ticks_incomplete, incidents_opened, incidents_resolved, updated_at)
           VALUES (?, 1, ?, ?, 0, 0, ?)
           ON CONFLICT(day) DO UPDATE SET ticks_total = ticks_total + 1, ticks_ok = ticks_ok + excluded.ticks_ok,
             ticks_incomplete = ticks_incomplete + excluded.ticks_incomplete, updated_at = excluded.updated_at`
        )
        .bind(day, outcome === 'ok' ? 1 : 0, outcome === 'incomplete' ? 1 : 0, nowIso),
      db
        .prepare(
          `INSERT INTO public_status_daily (day, ticks_total, ticks_ok, ticks_incomplete, incidents_opened, incidents_resolved, updated_at)
           SELECT substr(opened_at, 1, 10), 0, 0, 0, COUNT(*), SUM(resolved), ?
           FROM integrity_incidents INDEXED BY idx_incidents_type_id
           WHERE type IN (${INTEGRITY.map(() => '?').join(', ')}) AND opened_at >= ?
           GROUP BY substr(opened_at, 1, 10)
           ON CONFLICT(day) DO UPDATE SET incidents_opened = excluded.incidents_opened,
             incidents_resolved = excluded.incidents_resolved, updated_at = excluded.updated_at
           WHERE incidents_opened <> excluded.incidents_opened OR incidents_resolved <> excluded.incidents_resolved`
        )
        .bind(nowIso, ...INTEGRITY, windowStart),
    ]);
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 200);
    log(`[status-daily] write failed, tick not counted: ${msg}`);
  }
}
