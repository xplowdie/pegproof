/**
 * Regular trading sessions of the US stock exchanges (NYSE, Nasdaq and the others keep the same
 * calendar): 09:30 to 16:00 New York time, 13:00 on early-close days. The multiplier rule uses them
 * to find the last session before a split and the first split-adjusted one.
 *
 * Holidays and early closes are copied from https://www.nyse.com/markets/hours-calendars (read
 * 2026-11-09). A day outside the copied years throws, so a missing year fails loudly instead of
 * treating a holiday as a session. Days are New York calendar days, 'YYYY-MM-DD'; times are Unix
 * seconds. No Intl: New York's offset follows the US daylight-time rule.
 */

export const US_HOLIDAYS: ReadonlySet<string> = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);

/** Days the exchanges close at 13:00 New York time. */
export const US_EARLY_CLOSES: ReadonlySet<string> = new Set(['2026-11-27', '2026-12-24', '2027-11-26']);

const FIRST_YEAR = 2026;
const LAST_YEAR = 2027;
const DAY_MS = 86_400_000;

function parseDay(day: string): { y: number; m: number; d: number; ms: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new Error(`not a day: ${day}`);
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (y < FIRST_YEAR || y > LAST_YEAR) throw new Error(`${day} is outside the trading calendar (${FIRST_YEAR}-${LAST_YEAR}); extend us-sessions.ts`);
  return { y, m, d, ms: Date.UTC(y, m - 1, d) };
}

/** The UTC midnight of the n-th Sunday of a month (n = 1 or 2). */
function nthSunday(y: number, month: number, n: number): number {
  const first = Date.UTC(y, month - 1, 1);
  const toSunday = (7 - new Date(first).getUTCDay()) % 7;
  return first + (toSunday + 7 * (n - 1)) * DAY_MS;
}

/** Hours New York is behind UTC on that day's session: 4 in daylight time, 5 otherwise. */
function offsetHours(y: number, dayMs: number): number {
  return dayMs >= nthSunday(y, 3, 2) && dayMs < nthSunday(y, 11, 1) ? 4 : 5;
}

/** The day's regular session, or null on a weekend or a holiday. */
export function sessionOf(day: string): { open: number; close: number } | null {
  const { y, m, d, ms } = parseDay(day);
  const weekday = new Date(ms).getUTCDay();
  if (weekday === 0 || weekday === 6 || US_HOLIDAYS.has(day)) return null;
  const off = offsetHours(y, ms);
  const closeHour = US_EARLY_CLOSES.has(day) ? 13 : 16;
  return { open: Date.UTC(y, m - 1, d, 9 + off, 30) / 1000, close: Date.UTC(y, m - 1, d, closeHour + off) / 1000 };
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The last session day strictly before `day`. */
export function previousSession(day: string): string {
  let ms = parseDay(day).ms;
  for (;;) {
    ms -= DAY_MS;
    const candidate = dayOf(ms);
    if (sessionOf(candidate)) return candidate;
  }
}

/** The first session day strictly after `day`. */
export function nextSession(day: string): string {
  let ms = parseDay(day).ms;
  for (;;) {
    ms += DAY_MS;
    const candidate = dayOf(ms);
    if (sessionOf(candidate)) return candidate;
  }
}

/** The New York calendar day of an instant (Unix seconds). */
export function newYorkDay(unixSeconds: number): string {
  const ms = unixSeconds * 1000;
  const utc = new Date(ms);
  const y = utc.getUTCFullYear();
  const utcMidnight = Date.UTC(y, utc.getUTCMonth(), utc.getUTCDate());
  // The offset of the New York day can differ from the UTC day's only in the early hours of the two
  // switch Sundays, when no session runs; the UTC day's offset is close enough for a calendar day.
  return dayOf(ms - offsetHours(y, utcMidnight) * 3_600_000);
}
