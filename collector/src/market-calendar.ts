/**
 * 24/5 market calendar (see METHODOLOGY.md): trading sessions run 20:00 ET the previous day to
 * 20:00 ET, Monday-Friday. NYSE holidays erase the whole session, including a holiday's
 * Sunday-evening start (e.g. Labor Day Monday's session begins Sunday 20:00 ET).
 *
 * Pure functions of `nowIso` only: no other collector imports, no D1, no fetch, and never
 * `new Date()` without an argument.
 */

export type MarketState = 'open' | 'closed' | 'holiday';

/** NYSE full-day holidays, a static list. Early closes are not modeled (unknowable from a static
 * list); the public doc says so. Extend yearly. */
export const NYSE_HOLIDAYS: ReadonlySet<string> = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);

const ET_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
});

function etParts(nowIso: string): { date: string; hour: number; weekday: string } {
  const parts = ET_FMT.formatToParts(new Date(nowIso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  // `% 24`: some ICU versions report midnight as hour "24" under hour12: false.
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) % 24, weekday: get('weekday') };
}

function addHoursIso(nowIso: string, hours: number): string {
  return new Date(new Date(nowIso).getTime() + hours * 3_600_000).toISOString();
}

/**
 * The trading day (ET date + weekday) that `nowIso` belongs to: from 20:00 ET the previous day to
 * 20:00 ET on day D, the session is D's. When the ET hour is >= 20 the trading day is the next ET
 * calendar day, computed by adding 24h to the instant and re-running `etParts` (DST is ICU's job).
 */
function tradingDayParts(nowIso: string): { date: string; weekday: string } {
  const parts = etParts(nowIso);
  if (parts.hour >= 20) {
    const next = etParts(addHoursIso(nowIso, 24));
    return { date: next.date, weekday: next.weekday };
  }
  return { date: parts.date, weekday: parts.weekday };
}

/** The trading day (YYYY-MM-DD, ET calendar) a given instant belongs to. Exported for tests and
 * for the api worker. */
export function tradingDayOf(nowIso: string): string {
  return tradingDayParts(nowIso).date;
}

export function marketState(nowIso: string): MarketState {
  const { date, weekday } = tradingDayParts(nowIso);
  // Weekend/holiday status is decided by the trading day's weekday, not the instant's.
  if (weekday === 'Sat' || weekday === 'Sun') return 'closed';
  if (NYSE_HOLIDAYS.has(date)) return 'holiday';
  return 'open';
}
