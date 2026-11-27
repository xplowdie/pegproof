/**
 * The curated corporate actions behind the Multiplier pill (splits, company dividends and fund
 * distributions), and the reviews pegproof writes for single changes. Each action has at least one primary source (the company, the fund's sponsor or the
 * exchange); third-party pages only corroborate. A review that finds no action for a change (the one
 * path to red without a split mismatch) needs two sources and who confirmed it.
 */
import { dividendWindowEnd } from './multiplier-verdict.js';
import { previousSession, sessionOf } from './us-sessions.js';

export interface ActionSource {
  url: string;
  publisher: string;
  kind: 'primary' | 'corroboration';
  read_on: string;
}

export type CorporateAction =
  | { id: string; underlying: string; kind: 'split'; ratio_num: string; ratio_den: string; ex_date: string; exchange: string; sources: ActionSource[] }
  | { id: string; underlying: string; kind: 'cash_dividend' | 'stock_dividend'; declared: string; pay: string; sources: ActionSource[] }
  /** A fund's distribution: sponsors publish its ex-date, record and pay dates, not a declaration. */
  | { id: string; underlying: string; kind: 'fund_distribution'; ex_date: string; pay: string; sources: ActionSource[] };

export interface ChangeReview {
  chain_id: number;
  tx_hash: string;
  log_index: number;
  outcome: 'action' | 'no_action_found' | 'not_a_change';
  action_id: string | null;
  note: string;
  reviewed_on: string;
  sources: ActionSource[];
  confirmed_by: string | null;
}

export interface CorporateActionsFile {
  actions: CorporateAction[];
  reviews: ChangeReview[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TX = /^0x[0-9a-f]{64}$/;
const POSITIVE_INT = /^[1-9]\d*$/;
const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend|risky|trust/i;

function fail(where: string, problem: string): never {
  throw new Error(`corporate actions: ${where}: ${problem}`);
}

function day(where: string, field: string, v: unknown): string {
  if (typeof v !== 'string' || !DAY.test(v) || Number.isNaN(Date.parse(v))) fail(where, `${field} must be a YYYY-MM-DD day`);
  return v;
}

function text(where: string, field: string, v: unknown): string {
  if (typeof v !== 'string' || v.trim() === '') fail(where, `${field} must be a non-empty string`);
  return v;
}

function sources(where: string, v: unknown): ActionSource[] {
  if (!Array.isArray(v)) fail(where, 'sources must be a list');
  return v.map((s, i) => {
    const w = `${where} source ${i}`;
    if (typeof s?.url !== 'string' || !s.url.startsWith('https://')) fail(w, 'url must be https');
    if (s.kind !== 'primary' && s.kind !== 'corroboration') fail(w, 'kind must be primary or corroboration');
    return { url: s.url, publisher: text(w, 'publisher', s.publisher), kind: s.kind, read_on: day(w, 'read_on', s.read_on) };
  });
}

/** A window the rule computes from the trading calendar, or the action fails validation. */
function computable(where: string, window: () => string): void {
  try {
    window();
  } catch (e) {
    fail(where, `its window is outside the trading calendar: ${(e as Error).message}`);
  }
}

function action(a: any): CorporateAction {
  const where = `action ${a?.id ?? '?'}`;
  const base = { id: text(where, 'id', a?.id), underlying: text(where, 'underlying', a.underlying), sources: sources(where, a.sources) };
  if (!base.sources.some((s) => s.kind === 'primary')) fail(where, 'needs a primary source');
  if (a.kind === 'split') {
    if (!POSITIVE_INT.test(a.ratio_num ?? '') || !POSITIVE_INT.test(a.ratio_den ?? '')) fail(where, 'ratio_num and ratio_den must be positive integers');
    const ex = day(where, 'ex_date', a.ex_date);
    if (!sessionOf(ex)) fail(where, `ex_date ${ex} is not a trading session`);
    // The rule reads the session before the split at render: compute it here, so a gap in the
    // calendar fails at gen and never as a 500.
    computable(where, () => previousSession(ex));
    return { ...base, kind: 'split', ratio_num: a.ratio_num, ratio_den: a.ratio_den, ex_date: ex, exchange: text(where, 'exchange', a.exchange) };
  }
  if (a.kind === 'cash_dividend' || a.kind === 'stock_dividend') {
    const declared = day(where, 'declared', a.declared);
    const pay = day(where, 'pay', a.pay);
    if (declared > pay) fail(where, 'declared must not be after pay');
    computable(where, () => dividendWindowEnd(pay));
    return { ...base, kind: a.kind, declared, pay };
  }
  if (a.kind === 'fund_distribution') {
    const ex = day(where, 'ex_date', a.ex_date);
    const pay = day(where, 'pay', a.pay);
    if (!sessionOf(ex)) fail(where, `ex_date ${ex} is not a trading session`);
    if (ex > pay) fail(where, 'ex_date must not be after pay');
    computable(where, () => previousSession(ex));
    computable(where, () => dividendWindowEnd(pay));
    return { ...base, kind: 'fund_distribution', ex_date: ex, pay };
  }
  fail(where, 'kind must be split, cash_dividend, stock_dividend or fund_distribution');
}

function review(r: any, actionIds: ReadonlySet<string>): ChangeReview {
  const where = `review ${r?.tx_hash ?? '?'}:${r?.log_index ?? '?'}`;
  if (!Number.isInteger(r?.chain_id)) fail(where, 'chain_id must be an integer');
  if (typeof r.tx_hash !== 'string' || !TX.test(r.tx_hash)) fail(where, 'tx_hash must be 0x and 64 lowercase hex digits');
  if (!Number.isInteger(r.log_index) || r.log_index < 0) fail(where, 'log_index must be a non-negative integer');
  const note = typeof r.note === 'string' ? r.note : fail(where, 'note must be a string');
  if (VERDICT.test(note)) fail(where, 'note uses a verdict word');
  const out: ChangeReview = {
    chain_id: r.chain_id,
    tx_hash: r.tx_hash,
    log_index: r.log_index,
    outcome: r.outcome,
    action_id: r.action_id ?? null,
    note,
    reviewed_on: day(where, 'reviewed_on', r.reviewed_on),
    sources: sources(where, r.sources ?? []),
    confirmed_by: r.confirmed_by ?? null,
  };
  if (out.outcome === 'action') {
    if (!out.action_id || !actionIds.has(out.action_id)) fail(where, `action_id ${out.action_id} names no action`);
  } else if (out.outcome === 'no_action_found') {
    if (out.sources.length < 2) fail(where, 'no_action_found needs two sources');
    if (!out.confirmed_by) fail(where, 'no_action_found needs confirmed_by');
  } else if (out.outcome !== 'not_a_change') {
    fail(where, 'outcome must be action, no_action_found or not_a_change');
  }
  return out;
}

/** The file, checked; throws with the first problem. */
export function validateCorporateActions(file: unknown): CorporateActionsFile {
  const f = file as any;
  if (!f || !Array.isArray(f.actions) || !Array.isArray(f.reviews)) fail('file', 'needs actions and reviews lists');
  const actions = f.actions.map(action);
  const ids = new Set<string>();
  for (const a of actions) {
    if (ids.has(a.id)) fail(`action ${a.id}`, 'duplicate id');
    ids.add(a.id);
  }
  const reviews = f.reviews.map((r: unknown) => review(r, ids));
  const keys = new Set<string>();
  for (const r of reviews) {
    const k = `${r.chain_id}:${r.tx_hash}:${r.log_index}`;
    if (keys.has(k)) fail(`review ${k}`, 'duplicate review');
    keys.add(k);
  }
  return { actions, reviews };
}
