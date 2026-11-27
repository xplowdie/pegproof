/**
 * This week: dated lines across issuers for the home, newest first: the 7-day supply movers from the
 * Robinhood snapshot, open questions and exceptions by their since-day, look-alikes catalogued, and
 * site changes. A Coinbase question stays out while B20_PUBLIC is off.
 */
import catalogue from '../../registry/data/known_impostors.json' with { type: 'json' };
import type { Change } from './changes.js';
import type { OpenQuestion } from './open-questions.js';
import type { IssuerId } from './pill-types.js';
import type { SiteSnapshot } from './reads.js';

export interface WeekLine {
  day: string;
  issuer: IssuerId | null;
  text: string;
  href: string | null;
}

export interface WeekInput {
  snapshot: SiteSnapshot | null;
  questions: readonly OpenQuestion[];
  changes: readonly Change[];
  lookAlikes: readonly { first_seen: string; ticker: string }[];
  b20Public: boolean;
}

const WEEK_DAYS = 7;
const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const count = (n: number) => WORDS[n] ?? String(n);
const pct = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(Math.round(v))}%`;
const issuerPage = (id: IssuerId) => `/${id}`;

/** The catalogue's look-alikes (classification impostor) with the day each was first seen. */
export function catalogueLookAlikes(): { first_seen: string; ticker: string }[] {
  type Entry = { ticker: string; classification: string; sources: { as_of: string }[] };
  return (catalogue as Entry[])
    .filter((e) => e.classification === 'impostor' && e.sources.length > 0)
    .map((e) => ({ first_seen: e.sources.map((s) => s.as_of).sort()[0]!, ticker: e.ticker }));
}

export function thisWeek(now: Date, input: WeekInput): WeekLine[] {
  const from = new Date(now.getTime() - (WEEK_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const inWeek = (day: string) => day >= from && day <= now.toISOString().slice(0, 10);
  const lines: WeekLine[] = [];

  const agg = input.snapshot?.aggregates;
  const up = agg?.top_growing[0];
  const down = agg?.top_shrinking[0];
  if (input.snapshot && (up || down) && inWeek(input.snapshot.as_of_time.slice(0, 10))) {
    const parts = [up ? `Biggest 7-day supply rise: ${up.ticker} ${pct(up.change_7d_pct)}.` : null, down ? `Biggest fall: ${down.ticker} ${pct(down.change_7d_pct)}.` : null];
    lines.push({ day: input.snapshot.as_of_time.slice(0, 10), issuer: 'robinhood', text: parts.filter(Boolean).join(' '), href: '/robinhood' });
  }

  for (const q of input.questions) {
    if (q.state === 'green' || !inWeek(q.since)) continue;
    if (q.issuer === 'coinbase' && !input.b20Public) continue;
    lines.push({ day: q.since, issuer: q.issuer, text: `${q.state === 'red' ? 'Exception' : 'Open question'}: ${q.title}`, href: issuerPage(q.issuer) });
  }

  const byDay = new Map<string, string[]>();
  for (const l of input.lookAlikes) if (inWeek(l.first_seen)) byDay.set(l.first_seen, [...(byDay.get(l.first_seen) ?? []), l.ticker]);
  for (const [day, tickers] of byDay) {
    const sorted = [...new Set(tickers)].sort();
    const n = tickers.length;
    lines.push({ day, issuer: 'robinhood', text: `${count(n)} new look-alike${n === 1 ? '' : 's'} catalogued on Robinhood Chain: ${sorted.join(', ')}.`, href: null });
  }

  for (const c of input.changes) if (inWeek(c.date)) lines.push({ day: c.date, issuer: null, text: c.title, href: c.link ?? `/changes#${c.id}` });

  // Newest first; a stable sort keeps movers, questions, look-alikes, changes in that order within a day.
  return lines.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
}
