/**
 * The pill model: five scheduled checks per issuer and per token, the same five for every issuer.
 * A pill's colour says what pegproof found, not a grade: green, checked and it adds up; red, an
 * exception, each with its transaction(s); open (blue "?"), something pegproof looked at and cannot
 * explain yet; grey, not checked yet. Evaluators build token pills; rollUp makes the issuer pill.
 */
import type { OpenQuestion } from './open-questions.js';
import type { IssuerId, PillName } from './pill-types.js';

export type PillState = 'green' | 'red' | 'grey' | 'open';

/** One exception or open question, with what shows it. `token` null: about the issuer as a whole. */
export interface PillItem {
  token: string | null;
  symbol: string | null;
  state: 'red' | 'open';
  text: string;
  txs: string[];
  since: string | null;
  actions: { date: string; what: string }[];
  source: string | null;
  /** The same in plain words, without the issuer's name (the home's "This week"; events.ts plainOfItem). */
  plain?: string;
  /** The day it happened, when the item has one (a multiplier change): /events dates an item without `since` by it, not by the read. */
  day?: string;
}

/** What the pill is as of: a monitor's cursor, a list check day, or facts read on a day. */
export type PillAsOf = { kind: 'cursor'; block: number; time: string } | { kind: 'day'; day: string } | { kind: 'facts'; day: string } | null;

export interface Pill {
  name: PillName;
  state: PillState;
  /** Red items. */
  red: number;
  /** Open items. */
  open: number;
  /** Tokens checked, of `total`. */
  checked: number;
  total: number;
  /** What the check is measured against, per issuer (e.g. "attributed emission addresses"). */
  basis: string;
  items: PillItem[];
  asOf: PillAsOf;
  note: string | null;
}

export interface TokenPills {
  token: string;
  pills: Record<PillName, Pill>;
}

export type PillEvaluator = (now: Date) => { issuer: Record<PillName, Pill>; tokens: Map<string, Record<PillName, Pill>> };

export const PILL_TITLES: Record<PillName, string> = {
  supply: 'Supply',
  minters: 'Minters',
  multiplier: 'Multiplier',
  token_list: 'Token list',
  issuer_actions: 'Issuer actions',
};

/** Red if an item is red, else open if one is open, else green when anything was checked, else grey. */
function stateOf(items: readonly PillItem[], checked: number): PillState {
  if (items.some((i) => i.state === 'red')) return 'red';
  if (items.some((i) => i.state === 'open')) return 'open';
  return checked > 0 ? 'green' : 'grey';
}

function withItems(p: Pill, items: PillItem[]): Pill {
  return {
    ...p,
    items,
    red: items.filter((i) => i.state === 'red').length,
    open: items.filter((i) => i.state === 'open').length,
    state: stateOf(items, p.checked),
  };
}

export function greyPill(name: PillName, note: string, asOf: PillAsOf = null): Pill {
  return { name, state: 'grey', red: 0, open: 0, checked: 0, total: 0, basis: '', items: [], asOf, note };
}

/** The issuer pill from its tokens' pills: issuer-level items first, then each token's, in order. */
export function rollUp(name: PillName, tokens: readonly Pill[], basis: string, asOf: PillAsOf, issuerItems: PillItem[] = []): Pill {
  const checked = tokens.filter((t) => t.state !== 'grey').length;
  const base: Pill = { name, state: 'grey', red: 0, open: 0, checked, total: tokens.length, basis, items: [], asOf, note: null };
  return withItems(base, [...issuerItems, ...tokens.flatMap((t) => t.items)]);
}

/** "Supply", "Minters, 4 open", "Multiplier, 1 + 2 open", "Token list, 3", "Supply, 180 of 203 checked". */
export function pillLabel(p: Pill): string {
  const parts = [PILL_TITLES[p.name]];
  if (p.red > 0 && p.open > 0) parts.push(`${p.red} + ${p.open} open`);
  else if (p.red > 0) parts.push(String(p.red));
  else if (p.open > 0) parts.push(`${p.open} open`);
  if (p.state !== 'grey' && p.checked < p.total) parts.push(`${p.checked} of ${p.total} checked`);
  return parts.join(', ');
}

/**
 * Curated entries decide an item's state: matched by transaction first, then by token. An open
 * entry turns its items open (with since and what pegproof did), a green one removes them (explained),
 * a red one keeps them red. An entry never adds an item no finding produced.
 */
export function applyOpenQuestions(p: Pill, issuer: IssuerId, questions: readonly OpenQuestion[]): Pill {
  const mine = questions.filter((q) => q.issuer === issuer && q.pill === p.name);
  if (mine.length === 0) return p;
  const items: PillItem[] = [];
  for (const it of p.items) {
    const q =
      mine.find((m) => m.txs.some((t) => it.txs.includes(t))) ??
      mine.find((m) => m.txs.length === 0 && it.token !== null && m.tokens.includes(it.token));
    if (!q) items.push(it);
    else if (q.state !== 'green') items.push({ ...it, state: q.state, since: q.since, actions: q.actions });
  }
  return withItems(p, items);
}
