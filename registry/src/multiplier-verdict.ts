/**
 * The Multiplier rule, the same for every issuer: each change of a token's shares-per-token multiplier
 * must fall on a corporate action of its stock. A split's change takes effect at the start of the first
 * split-adjusted session (after the close of the last pre-split session, at most GRACE after the open)
 * with the company's ratio; a dividend's change falls between its declaration and the fifth US session
 * after its pay date, a fund distribution's between the US session before its ex-date and the fifth US
 * session after its pay date (sponsors publish no declaration date; its size is not judged). A change with no curated entry is an open question, never an exception: red needs a
 * split that differs, or a review that found no action.
 *
 * Events are folded first into the changes that took effect: a scheduled update replaces any earlier
 * pending one, a cancel drops it, and an update to the value already in force changes nothing.
 */
import type { ChangeReview, CorporateAction, CorporateActionsFile } from './corporate-actions.js';
import { stockKey } from './stock-key.js';
import { newYorkDay, nextSession, previousSession, sessionOf } from './us-sessions.js';

export interface MultiplierEvent {
  chain_id: number;
  token: string;
  /** The stock's US ticker. */
  underlying: string;
  block: number;
  block_time: number;
  tx_hash: string;
  log_index: number;
  kind: 'scheduled' | 'instant' | 'cancelled';
  old: string | null;
  new: string;
  effective_at: number;
}

export interface EffectiveChange {
  chain_id: number;
  token: string;
  underlying: string;
  from: string | null;
  to: string;
  effective_at: number;
  txs: { tx_hash: string; log_index: number; block_time: number }[];
  pending: boolean;
}

export type ChangeState = 'green' | 'red' | 'open' | 'pending';
export type ChangeReason =
  | 'split'
  | 'dividend_window'
  | 'split_ratio_differs'
  | 'split_date_differs'
  | 'no_action_found'
  | 'no_entry_yet'
  | 'scheduled';

export interface ChangeVerdict {
  token: string;
  underlying: string;
  from: string | null;
  to: string;
  effective_at: number;
  txs: { tx_hash: string; log_index: number; block_time: number }[];
  state: ChangeState;
  reason: ChangeReason;
  action_id: string | null;
  /** When a red change was undone: the revert's own transactions are in `txs`. */
  reverted_at: number | null;
}

export interface TokenMultiplierVerdict {
  token: string;
  state: 'green' | 'red' | 'open';
  changes: ChangeVerdict[];
}

/** Seconds after the open of the first split-adjusted session in which a split's change still counts. */
export const SPLIT_GRACE_SECONDS = 900;
/** How far, in days, a split's ex-date may be from a change to be considered for it. */
const SPLIT_SEARCH_DAYS = 7;
/** A change at least this large (either way) that misses a nearby split's ratio is that split, wrongly. */
const SPLIT_SIZED = { num: 11n, den: 10n };
/**
 * A dividend's change counts up to this many US sessions after its pay date: Robinhood applies most
 * dividends the session after payment, some later (MU three sessions after). The maintainer's decision, 2026-11-10.
 */
export const DIVIDEND_SESSIONS_AFTER_PAY = 5;

/** The last New York day a dividend paid on `pay` may take effect. */
export function dividendWindowEnd(pay: string): string {
  let day = pay;
  for (let i = 0; i < DIVIDEND_SESSIONS_AFTER_PAY; i++) day = nextSession(day);
  return day;
}

type Distribution = Exclude<CorporateAction, { kind: 'split' }>;

/** The first New York day a dividend or distribution may take effect. */
function windowStart(a: Distribution): string {
  switch (a.kind) {
    case 'cash_dividend':
    case 'stock_dividend':
      return a.declared;
    case 'fund_distribution':
      // The earliest fund changes seen came the evening before the ex-date, 00:10 UTC (SPY, XLK, VTI,
      // SGOV from September 2026); others on the ex-date's evening or after payment.
      return previousSession(a.ex_date);
  }
}

const tokenKey = (e: { chain_id: number; token: string }) => `${e.chain_id}:${e.token.toLowerCase()}`;
const txOf = (e: MultiplierEvent) => ({ tx_hash: e.tx_hash, log_index: e.log_index, block_time: e.block_time });

function foldToken(events: readonly MultiplierEvent[], nowSec: number): EffectiveChange[] {
  const sorted = [...events].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
  const out: EffectiveChange[] = [];
  let current: string | null = sorted[0]?.old ?? null;
  let pending: MultiplierEvent | null = null;
  const apply = (e: MultiplierEvent, at: number) => {
    if (e.new === current) return;
    out.push({ chain_id: e.chain_id, token: e.token, underlying: e.underlying, from: current, to: e.new, effective_at: at, txs: [txOf(e)], pending: false });
    current = e.new;
  };
  for (const e of sorted) {
    if (pending && pending.effective_at <= e.block_time) {
      apply(pending, pending.effective_at);
      pending = null;
    }
    if (e.kind === 'cancelled') pending = null;
    else if (e.kind === 'scheduled' && e.effective_at > e.block_time) pending = e;
    else {
      pending = null;
      apply(e, e.block_time);
    }
  }
  if (pending) {
    if (pending.effective_at <= nowSec) apply(pending, pending.effective_at);
    else if (pending.new !== current) {
      out.push({ chain_id: pending.chain_id, token: pending.token, underlying: pending.underlying, from: current, to: pending.new, effective_at: pending.effective_at, txs: [txOf(pending)], pending: true });
    }
  }
  return out;
}

/** The changes that took effect (and any still scheduled), per token, in order. */
export function effectiveChanges(events: readonly MultiplierEvent[], nowSec: number): EffectiveChange[] {
  const byToken = new Map<string, MultiplierEvent[]>();
  for (const e of events) {
    const k = tokenKey(e);
    if (!byToken.has(k)) byToken.set(k, []);
    byToken.get(k)!.push(e);
  }
  return [...byToken.values()].flatMap((evs) => foldToken(evs, nowSec));
}

/** new/old within 1% of num/den, in integers. */
function ratioMatches(from: string, to: string, num: string, den: string): boolean {
  const lhs = BigInt(to) * BigInt(den);
  const rhs = BigInt(from) * BigInt(num);
  const diff = lhs > rhs ? lhs - rhs : rhs - lhs;
  return diff * 100n <= rhs;
}

function splitSized(from: string, to: string): boolean {
  const a = BigInt(from);
  const b = BigInt(to);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return hi * SPLIT_SIZED.den >= lo * SPLIT_SIZED.num;
}

const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);

function verdictFor(c: EffectiveChange, actions: readonly CorporateAction[], reviews: ReadonlyMap<string, ChangeReview>, grace: number): ChangeVerdict | null {
  const base = { token: c.token, underlying: c.underlying, from: c.from, to: c.to, effective_at: c.effective_at, txs: c.txs, action_id: null, reverted_at: null };
  if (c.pending) return { ...base, state: 'pending', reason: 'scheduled' };

  const review = c.txs.map((t) => reviews.get(`${c.chain_id}:${t.tx_hash}:${t.log_index}`)).find((r) => r !== undefined);
  if (review?.outcome === 'not_a_change') return null;
  if (review?.outcome === 'no_action_found') return { ...base, state: 'red', reason: 'no_action_found' };
  const reviewed = review?.outcome === 'action' ? actions.find((a) => a.id === review.action_id) : undefined;

  const key = stockKey(c.underlying);
  const day = newYorkDay(c.effective_at);
  const mine = reviewed ? [reviewed] : actions.filter((a) => stockKey(a.underlying) === key);
  const nearSplits = mine.filter(
    (a): a is Extract<CorporateAction, { kind: 'split' }> =>
      a.kind === 'split' && Math.abs(dayMs(a.ex_date) - dayMs(day)) <= SPLIT_SEARCH_DAYS * 86_400_000
  );

  if (c.from !== null) {
    const split = nearSplits.find((s) => ratioMatches(c.from!, c.to, s.ratio_num, s.ratio_den));
    if (split) {
      const lastClose = sessionOf(previousSession(split.ex_date))!.close;
      const firstOpen = sessionOf(split.ex_date)!.open;
      const inWindow = c.effective_at > lastClose && c.effective_at <= firstOpen + grace;
      return { ...base, action_id: split.id, state: inWindow ? 'green' : 'red', reason: inWindow ? 'split' : 'split_date_differs' };
    }
  }
  const dividend = mine.find((a): a is Distribution => a.kind !== 'split' && windowStart(a) <= day && day <= dividendWindowEnd(a.pay));
  if (dividend) return { ...base, action_id: dividend.id, state: 'green', reason: 'dividend_window' };
  if (c.from !== null && nearSplits.length > 0 && splitSized(c.from, c.to)) {
    return { ...base, action_id: nearSplits[0]!.id, state: 'red', reason: 'split_ratio_differs' };
  }
  return { ...base, state: 'open', reason: 'no_entry_yet' };
}

/** A change back to the value before a red change, by the close of the next session, is that red
 * change's revert: one exception with both transactions, not a second one. */
function isRevertOf(c: EffectiveChange, red: ChangeVerdict): boolean {
  if (red.state !== 'red' || red.reverted_at !== null || c.pending || c.to !== red.from) return false;
  return c.effective_at <= sessionOf(nextSession(newYorkDay(red.effective_at)))!.close;
}

export function multiplierVerdict(
  events: readonly MultiplierEvent[],
  file: CorporateActionsFile,
  nowSec: number,
  graceSec: number = SPLIT_GRACE_SECONDS
): TokenMultiplierVerdict[] {
  const reviews = new Map(file.reviews.map((r) => [`${r.chain_id}:${r.tx_hash}:${r.log_index}`, r]));
  const byToken = new Map<string, { token: string; changes: EffectiveChange[] }>();
  for (const e of events) {
    const k = tokenKey(e);
    if (!byToken.has(k)) byToken.set(k, { token: e.token, changes: [] });
  }
  for (const c of effectiveChanges(events, nowSec)) byToken.get(tokenKey(c))!.changes.push(c);

  return [...byToken.values()].map(({ token, changes }) => {
    const verdicts: ChangeVerdict[] = [];
    for (const c of changes) {
      const last = verdicts[verdicts.length - 1];
      if (last && isRevertOf(c, last)) {
        last.txs = [...last.txs, ...c.txs];
        last.reverted_at = c.effective_at;
        continue;
      }
      const v = verdictFor(c, file.actions, reviews, graceSec);
      if (v) verdicts.push(v);
    }
    const state = verdicts.some((v) => v.state === 'red') ? 'red' : verdicts.some((v) => v.state === 'open') ? 'open' : 'green';
    return { token, state, changes: verdicts };
  });
}
