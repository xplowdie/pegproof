/**
 * What pegproof saw, dated, with its transactions: every exception and open question the checks
 * already carry (the pills' items, so the switches hide what they hide), plus the look-alike
 * catalogue by the day each was first seen. Nothing here is written by hand, and nothing is read
 * from D1 beyond what the comparison already read.
 */
import type { Comparison } from './comparison.js';
import type { QuestionId } from './control.js';
import { ISSUER_IDS, type IssuerId, type PillName } from './pill-types.js';
import type { Pill, PillAsOf, PillItem } from './pills.js';
import type { ControlRecordJson } from './reads.js';
import { coinbaseStockKey } from './pills/coinbase.js';
import type { B20Use } from '../../b20/src/core/uses.js';
import { coinbaseUseEvents } from './coinbase-uses.js';

/** What /events' chip says: an exception the checks confirmed, an open question, look-alikes
 * catalogued, or one of Robinhood's uses of its powers. */
export type EventKind = 'exception' | 'open' | 'copycats' | 'use';

export interface SiteEvent {
  day: string;
  issuer: IssuerId;
  symbol: string | null;
  text: string;
  /** One sentence in plain words, with the issuer's name or a count first (the home's "This week"). */
  plain: string;
  state: 'red' | 'open' | null;
  kind: EventKind;
  txs: string[];
  href: string | null;
  question: QuestionId | null;
}

const QUESTION_OF: Record<PillName, QuestionId | null> = {
  minters: 'create',
  multiplier: 'multiplier',
  supply: 'supply',
  token_list: null,
  issuer_actions: null,
};

const ISSUER_NAME: Record<IssuerId, string> = { robinhood: 'Robinhood', coinbase: 'Coinbase', ondo: 'Ondo', xstocks: 'xStocks', bstocks: 'bStocks' };

/** A pill item in plain words: the issuer, then the item's own plain sentence, else its text. */
export function plainOfItem(issuer: IssuerId, item: PillItem): string {
  return item.plain ? `${ISSUER_NAME[issuer]} ${item.plain}` : `${ISSUER_NAME[issuer]}: ${item.text}`;
}

/** "A, B and C": each ticker once, in first-seen order. */
function andList(xs: readonly string[]): string {
  const u = [...new Set(xs)];
  return u.length <= 1 ? (u[0] ?? '') : `${u.slice(0, -1).join(', ')} and ${u[u.length - 1]}`;
}

/** A record-of-use line after Robinhood's name: a sentence that starts with a word reads on
 * ("Robinhood paused every token"); one that starts with a role name or an acronym keeps it ("Robinhood:
 * MINTER_ROLE granted to …"). */
export function recordPlain(text: string): string {
  return /^[A-Z][a-z]/.test(text) ? `Robinhood ${text[0]!.toLowerCase()}${text.slice(1)}` : `Robinhood: ${text}`;
}

/** One day's catalogued look-alikes in plain words. */
export function lookAlikesPlain(tickers: readonly string[]): string {
  return `${tickers.length} new token${tickers.length === 1 ? '' : 's'} copying ${andList(tickers)} on Robinhood Chain`;
}

const ISSUER_PAGE: Record<IssuerId, string> = { robinhood: '/robinhood', coinbase: '/coinbase', ondo: '/ondo', xstocks: '/xstocks', bstocks: '/bstocks' };

function asOfDay(a: PillAsOf): string | null {
  if (a === null) return null;
  return a.kind === 'cursor' ? a.time.slice(0, 10) : a.day;
}

/** Where an item links: a Robinhood token's page by its address; a Coinbase token's stock page by key (/t/
 * resolves no Base address; every Coinbase stock has a page while B20's summary does); the issuer page
 * without a token. */
function hrefOf(issuer: IssuerId, item: PillItem): string {
  if (!item.token) return ISSUER_PAGE[issuer];
  if (issuer !== 'coinbase') return `/t/${item.token}`;
  return item.symbol ? `/t/${coinbaseStockKey(item.symbol)}` : ISSUER_PAGE.coinbase;
}

function fromPills(issuer: IssuerId, pills: Record<PillName, Pill>): SiteEvent[] {
  return (Object.keys(pills) as PillName[]).flatMap((name) =>
    pills[name].items.flatMap((item): SiteEvent[] => {
      const day = item.since ?? item.day ?? asOfDay(pills[name].asOf);
      if (!day) return [];
      return [{
        day: day.slice(0, 10),
        issuer,
        symbol: item.symbol,
        text: item.text,
        plain: plainOfItem(issuer, item),
        state: item.state,
        kind: item.state === 'red' ? ('exception' as const) : ('open' as const),
        txs: item.txs,
        href: hrefOf(issuer, item),
        question: QUESTION_OF[name],
      }];
    })
  );
}

/** "NVDA, AMC (2), GME": each ticker once, in first-seen order, with its count when above one. */
function named(tickers: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const t of tickers) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].map(([t, n]) => (n > 1 ? `${t} (${n})` : t)).join(', ');
}

function fromLookAlikes(lookAlikes: readonly { first_seen: string; ticker: string }[]): SiteEvent[] {
  const byDay = new Map<string, string[]>();
  for (const l of lookAlikes) byDay.set(l.first_seen, [...(byDay.get(l.first_seen) ?? []), l.ticker]);
  return [...byDay].map(([day, tickers]) => ({
    day,
    issuer: 'robinhood' as const,
    symbol: null,
    text: `${tickers.length} look-alike${tickers.length === 1 ? '' : 's'} of ${named(tickers)} catalogued`,
    plain: lookAlikesPlain(tickers),
    state: null,
    kind: 'copycats' as const,
    txs: [],
    href: null,
    question: null,
  }));
}

/** A day's count of Blocked or Unblocked events: events, not distinct addresses (an account blocked twice counts twice). */
const accounts = (verb: string, n: number) => (n === 1 ? `${verb} an account once` : `${verb} accounts ${n.toLocaleString('en-US')} times`);
const day = (time: string) => time.slice(0, 10);

/**
 * Robinhood's uses of its powers from the record the collector reads (Blocked, Unblocked, Paused,
 * Unpaused, code replaced, roles granted and revoked), one event per UTC day and kind, newest first.
 * A day's blocks and unblocks are one event: the record lists that day's transactions without
 * telling them apart. A record not read through is no event, as on the answer lines.
 */
export function controlEvents(record: ControlRecordJson | null | undefined): SiteEvent[] {
  if (!record?.complete) return [];
  const out: SiteEvent[] = [];
  const add = (d: string, text: string, txs: string[], question: QuestionId) =>
    out.push({ day: d, issuer: 'robinhood', symbol: null, text, plain: recordPlain(text), state: null, kind: 'use', txs, href: '/robinhood#record', question });

  for (const d of record.blocked.days) {
    const words = [d.blocked ? accounts('Blocked', d.blocked) : '', d.unblocked ? accounts(d.blocked ? 'unblocked' : 'Unblocked', d.unblocked) : ''].filter(Boolean).join(' and ');
    const total = d.txs.length + d.more;
    add(d.day, d.more ? `${words} (${total.toLocaleString('en-US')} transactions; the first ${d.txs.length} linked)` : words, d.txs, 'freeze');
  }

  const pauses = new Map<string, { n: number; txs: string[] }>();
  const unpauses = new Map<string, string[]>();
  for (const u of record.paused.uses) {
    const p = pauses.get(day(u.paused.time)) ?? { n: 0, txs: [] };
    p.n++;
    p.txs.push(u.paused.tx);
    pauses.set(day(u.paused.time), p);
    if (!u.unpaused) continue;
    if (day(u.unpaused.time) === day(u.paused.time)) p.txs.push(u.unpaused.tx);
    else unpauses.set(day(u.unpaused.time), [...(unpauses.get(day(u.unpaused.time)) ?? []), u.unpaused.tx]);
  }
  for (const [d, p] of pauses) add(d, p.n === 1 ? 'Paused every token' : `Paused every token ${p.n} times`, p.txs, 'freeze');
  for (const [d, txs] of unpauses) add(d, 'Unpaused every token', txs, 'freeze');

  // The record keeps the last change only; earlier ones are counted on the answer line.
  const c = record.code.last_change;
  if (c) add(day(c.time), 'Code replaced', [c.tx], 'change');

  const roles = new Map<string, { d: string; granted: boolean; account: string; roles: string[]; txs: string[] }>();
  for (const r of [...record.roles.changes].reverse()) {
    const key = `${day(r.at.time)}|${r.granted}|${r.account}`;
    const g = roles.get(key) ?? { d: day(r.at.time), granted: r.granted, account: r.account, roles: [], txs: [] };
    if (!g.roles.includes(r.role)) g.roles.push(r.role);
    if (!g.txs.includes(r.at.tx)) g.txs.push(r.at.tx);
    roles.set(key, g);
  }
  for (const g of roles.values()) add(g.d, `${g.roles.join(' and ')} ${g.granted ? 'granted to' : 'revoked from'} ${g.account}`, g.txs, 'create');

  return out.map((e, i) => ({ e, i })).sort((a, b) => b.e.day.localeCompare(a.e.day) || a.i - b.i).map(({ e }) => e);
}

/** Newest first; on the same day, in the issuers' order. */
function newestFirst(all: readonly SiteEvent[]): SiteEvent[] {
  return all
    .map((e, i) => ({ e, i }))
    .sort((a, b) => b.e.day.localeCompare(a.e.day) || ISSUER_IDS.indexOf(a.e.issuer) - ISSUER_IDS.indexOf(b.e.issuer) || a.i - b.i)
    .map(({ e }) => e);
}

/** `control` and `coinbaseUses`: Robinhood's and Coinbase's records of use, on the issuer pages and /events
 * only (not the home's "This week"). */
export function eventsOf(cmp: Comparison, lookAlikes: readonly { first_seen: string; ticker: string }[], control?: ControlRecordJson | null, coinbaseUses?: readonly B20Use[] | null): SiteEvent[] {
  return newestFirst([...fromPills('robinhood', cmp.rh.issuer), ...fromPills('coinbase', cmp.cb.issuer), ...fromLookAlikes(lookAlikes), ...controlEvents(control), ...coinbaseUseEvents(coinbaseUses)]);
}

/** /coinbase's events: its pills' items and its record of use, from the B20 summary alone. */
export function coinbaseEvents(pills: Record<PillName, Pill>, uses: readonly B20Use[] | null | undefined): SiteEvent[] {
  return newestFirst([...fromPills('coinbase', pills), ...coinbaseUseEvents(uses)]);
}
