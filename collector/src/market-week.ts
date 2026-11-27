/**
 * The market-week calendar: pure functions of an ISO instant, no D1 and no clock. A market week
 * ends at the close of its last trading session, 20:00 America/New_York on the last
 * Monday-to-Friday day that is not an NYSE holiday, so a holiday Friday ends the week on Thursday.
 * Times are resolved through the time zone database, never a fixed offset. Shared by the
 * collector's weekly freeze (report-week.ts) and the api's report pages.
 */
import { NYSE_HOLIDAYS } from './market-calendar.js';

export interface ClosedWeek {
  week: string;
  closeIso: string;
}

/** The weekly freeze window, measured from a week's close: no freeze before FREEZE_GRACE_MS; a
 * complete ledger freezes from then on; an incomplete one is frozen as incomplete from
 * FREEZE_DEADLINE_MS; after FREEZE_WINDOW_END_MS the week is missed. Here, not in report-week.ts,
 * so the api can explain an unpublished week without importing D1 write code. */
export const FREEZE_GRACE_MS = 60 * 60 * 1000;
export const FREEZE_DEADLINE_MS = 40 * 60 * 60 * 1000;
export const FREEZE_WINDOW_END_MS = FREEZE_DEADLINE_MS + 2 * 60 * 60 * 1000;

const ET = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function etParts(ms: number): { weekday: string; y: number; m: number; d: number; hour: number; minute: number } {
  const p = Object.fromEntries(ET.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { weekday: p.weekday, y: Number(p.year), m: Number(p.month), d: Number(p.day), hour: Number(p.hour), minute: Number(p.minute) };
}

/** ISO-8601 week label of a calendar date, e.g. 2026-w40. */
function isoWeekLabel(y: number, m: number, d: number): string {
  const date = new Date(Date.UTC(y, m - 1, d));
  const dow = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dow);
  const isoYear = date.getUTCFullYear();
  const week = Math.ceil(((date.getTime() - Date.UTC(isoYear, 0, 1)) / 86_400_000 + 1) / 7);
  return `${isoYear}-w${String(week).padStart(2, '0')}`;
}

function dayKey(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** True when no Monday-to-Friday trading day follows this calendar date within its ISO week. */
function isLastTradingDay(y: number, m: number, d: number): boolean {
  const date = new Date(Date.UTC(y, m - 1, d));
  const dow = date.getUTCDay();
  if (dow < 1 || dow > 5 || NYSE_HOLIDAYS.has(dayKey(y, m, d))) return false;
  for (let k = 1; dow + k <= 5; k++) {
    const n = new Date(Date.UTC(y, m - 1, d + k));
    if (!NYSE_HOLIDAYS.has(dayKey(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate()))) return false;
  }
  return true;
}

/** The instant of 20:00 ET on a calendar date, resolved through the time zone database. */
function closeInstant(y: number, m: number, d: number): number {
  const guess = Date.UTC(y, m - 1, d, 20, 0);
  const p = etParts(guess);
  // The wall clock the zone shows at the guess, minus the guess itself, is the zone's offset there.
  const offset = Date.UTC(p.y, p.m - 1, p.d, p.hour, p.minute) - guess;
  return guess - offset;
}

/** The most recent week-closing session (20:00 ET on a week's last trading day) at or before `nowIso`. */
export function lastClosedWeek(nowIso: string): ClosedWeek {
  const now = Date.parse(nowIso);
  const today = etParts(now);
  // A week has at most 5 trading days and a holiday can only shorten it, so the latest close is
  // within 9 ET calendar days (a long weekend plus the week's own closing day).
  for (let i = 0; i < 9; i++) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d - i));
    const y = day.getUTCFullYear();
    const m = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    const t = closeInstant(y, m, d);
    if (t <= now && isLastTradingDay(y, m, d)) return { week: isoWeekLabel(y, m, d), closeIso: new Date(t).toISOString() };
  }
  throw new Error(`no week-closing session found before ${nowIso}`);
}

const LONG = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

/** The ET calendar day of a week's close, e.g. "Friday 9 October 2026". */
export function weekEndingLabel(closeIso: string): string {
  return LONG.format(new Date(closeIso)).replace(',', '');
}

/** The number of ISO weeks in a year: 53 when 1 January is a Thursday, or a Wednesday in a leap
 * year, otherwise 52. */
export function isoWeeksInYear(year: number): number {
  const jan1 = new Date(Date.UTC(year, 0, 1)).getUTCDay();
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return jan1 === 4 || (jan1 === 3 && leap) ? 53 : 52;
}
