/**
 * Robinhood's five pills, from data the home already reads in one statement (readComparisonData),
 * the curated Minters history and open questions, and the multiplier verdicts when that pill is on.
 * Pure: no I/O. A missing producer is grey with words, never green.
 */
import { MINTERS_HISTORY, OPEN_QUESTIONS } from '../curated.gen.js';
import type { MintersHistory } from '../minters-history.js';
import type { OpenQuestion } from '../open-questions.js';
import { PILL_NAMES, type PillName } from '../pill-types.js';
import { applyOpenQuestions, greyPill, rollUp, type Pill, type PillAsOf, type PillEvaluator, type PillItem } from '../pills.js';
import type { ComparisonData } from '../reads.js';
import { REGISTRY } from '../registry.gen.js';
import { changeItem, MULTIPLIER_BASIS, type MultiplierInput } from './multiplier.js';

export const ROBINHOOD_LIST_SOURCE = 'https://api.robinhood.com/rhj/assets';
/** A list check older than this many days greys the Token list pill. */
export const LIST_STALE_DAYS = 2;
/** About an hour of Robinhood Chain blocks: detectors further behind the snapshot say so. */
export const DETECTORS_BEHIND_BLOCKS = 36_000;

const BASIS: Record<PillName, string> = {
  supply: 'totalSupply() against every mint minus every burn since the first block',
  minters: "the token's attributed emission addresses and Robinhood's platform emission addresses",
  multiplier: MULTIPLIER_BASIS,
  token_list: "Robinhood's published token list",
  issuer_actions: 'public notices by the issuer',
};

type Pills = Record<PillName, Pill>;

/** The curated inputs, the generated files by default (tests pass their own). */
export interface RobinhoodCurated {
  history: MintersHistory;
  questions: readonly OpenQuestion[];
}
const CURATED: RobinhoodCurated = { history: MINTERS_HISTORY, questions: OPEN_QUESTIONS };

function tokenPill(name: PillName, items: PillItem[], asOf: PillAsOf, checked = true): Pill {
  const p: Pill = { name, state: 'grey', red: 0, open: 0, checked: checked ? 1 : 0, total: 1, basis: BASIS[name], items: [], asOf, note: null };
  return rollUp(name, checked ? [{ ...p, state: 'green' }] : [p], BASIS[name], asOf, items);
}

const daysBetween = (a: string, b: Date) => (b.getTime() - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Supply is the hourly full-history check, so its as-of is that check's own: the block each token
 * was compared at and when the check ran, never the snapshot cursor (which can be an hour newer and
 * names a block nothing was compared at). The issuer's is the oldest of both: every token was
 * compared at or after that block, checked at or after that time. Null where nothing was compared,
 * or where the site JSON does not carry the blocks. */
function supplyPills(data: ComparisonData): { tokens: Map<string, Pill>; asOf: PillAsOf } {
  const snap = data.snapshot;
  const sh = snap?.history;
  const asOf: PillAsOf =
    sh?.oldest_snap_block != null && sh.oldest_checked_at != null ? { kind: 'cursor', block: sh.oldest_snap_block, time: sh.oldest_checked_at } : null;
  const byAddress = new Map((snap?.tokens ?? []).map((t) => [t.address.toLowerCase(), t]));
  const tokens = new Map<string, Pill>();
  for (const r of REGISTRY) {
    const a = r.address.toLowerCase();
    const h = byAddress.get(a)?.history;
    const own: PillAsOf = h?.snap_block != null && h.status !== 'ledger-behind' ? { kind: 'cursor', block: h.snap_block, time: h.checked_at } : null;
    if (!h || h.status === 'ledger-behind') tokens.set(a, tokenPill('supply', [], null, false));
    else if (h.status === 'match') tokens.set(a, tokenPill('supply', [], own));
    else {
      const text = `totalSupply() differs from mints minus burns by ${h.diff ?? 'an unknown amount'} (raw units)`;
      tokens.set(a, tokenPill('supply', [{ token: a, symbol: r.ticker, state: 'red', text, txs: [], since: null, actions: [], source: null }], own));
    }
  }
  return { tokens, asOf };
}

function mintersPills(data: ComparisonData, curated: RobinhoodCurated): { tokens: Map<string, Pill>; asOf: PillAsOf; note: string | null } {
  const snap = data.snapshot;
  const block = data.detectorBacklogFrom === null ? (snap?.as_of_block ?? null) : data.detectorBacklogFrom - 1;
  const asOf: PillAsOf = block !== null && snap ? { kind: 'cursor', block, time: snap.as_of_time } : null;
  const notes: string[] = [];
  if (snap && data.detectorBacklogFrom !== null && snap.as_of_block - (data.detectorBacklogFrom - 1) > DETECTORS_BEHIND_BLOCKS) {
    notes.push(`detectors behind since block ${(data.detectorBacklogFrom - 1).toLocaleString('en-US')}`);
  }
  if (data.minterExceptions.capped) notes.push('200 or more mints outside the emission addresses; the list is cut');

  // Every mint outside the emission set, once: the history pass (red) and R2's rows (open while
  // reviewed, red when confirmed), keyed by transaction and log index.
  const mints = new Map<string, { token: string; to: string; tx: string; state: 'red' | 'open' }>();
  for (const o of curated.history.outside) mints.set(`${o.tx_hash}:${o.log_index}`, { token: o.token, to: o.to, tx: o.tx_hash, state: 'red' });
  for (const r of data.minterExceptions.rows) {
    const key = `${r.tx_hash}:${r.log_index}`;
    if (r.state === 'confirmed') mints.set(key, { token: r.token, to: r.to, tx: r.tx_hash, state: 'red' });
    else if (!mints.has(key)) mints.set(key, { token: r.token, to: r.to, tx: r.tx_hash, state: 'open' });
  }
  const groups = new Map<string, PillItem>();
  const ticker = new Map(REGISTRY.map((r) => [r.address.toLowerCase(), r.ticker]));
  for (const m of mints.values()) {
    const k = `${m.token}|${m.to}|${m.state}`;
    const g = groups.get(k) ?? { token: m.token, symbol: ticker.get(m.token) ?? null, state: m.state, text: '', txs: [], since: null, actions: [], source: null };
    g.txs.push(m.tx);
    groups.set(k, g);
  }
  for (const g of groups.values()) {
    const to = [...mints.values()].find((m) => m.tx === g.txs[0])!.to;
    g.text = `${g.txs.length} mint${g.txs.length === 1 ? '' : 's'} to ${short(to)}, outside the emission addresses`;
  }

  const checkedSet = new Set(curated.history.tokens);
  const unchecked = new Set(curated.history.no_emission_set);
  const tokens = new Map<string, Pill>();
  for (const r of REGISTRY) {
    const a = r.address.toLowerCase();
    const items = [...groups.values()].filter((g) => g.token === a);
    const p = tokenPill('minters', items, asOf, checkedSet.has(a) && !unchecked.has(a));
    tokens.set(a, applyOpenQuestions(p, 'robinhood', curated.questions));
  }
  return { tokens, asOf, note: notes.length > 0 ? notes.join('; ') : null };
}

function tokenListPills(data: ComparisonData, now: Date): { tokens: Map<string, Pill>; issuerItems: PillItem[]; asOf: PillAsOf; note: string | null } {
  const tokens = new Map<string, Pill>();
  if (data.listDay === null || daysBetween(data.listDay, now) > LIST_STALE_DAYS) {
    const note = data.listDay === null ? 'list not checked yet' : `list not read since ${data.listDay}`;
    for (const r of REGISTRY) tokens.set(r.address.toLowerCase(), greyPill('token_list', note));
    return { tokens, issuerItems: [], asOf: data.listDay ? { kind: 'day', day: data.listDay } : null, note };
  }
  const asOf: PillAsOf = { kind: 'day', day: data.listDay };
  const KIND_TEXT: Record<string, string> = {
    missing: 'tracked here, not on the list',
    inactive: 'on the list with an inactive status',
    symbol: 'the list gives another symbol',
    invalid: 'the list entry is not a valid token',
  };
  const perToken = new Map<string, PillItem[]>();
  const issuerItems: PillItem[] = [];
  const ticker = new Map(REGISTRY.map((r) => [r.address.toLowerCase(), r.ticker]));
  for (const f of data.listFindings) {
    const [kind, address = ''] = f.split(':');
    const a = address.toLowerCase();
    if (kind === 'new') {
      issuerItems.push({ token: null, symbol: null, state: 'open', text: `on the list, not tracked here yet: ${short(a)}`, txs: [], since: data.listDay, actions: [], source: ROBINHOOD_LIST_SOURCE });
    } else if (kind && KIND_TEXT[kind]) {
      const item: PillItem = { token: a, symbol: ticker.get(a) ?? null, state: 'red', text: KIND_TEXT[kind], txs: [], since: null, actions: [], source: ROBINHOOD_LIST_SOURCE };
      perToken.set(a, [...(perToken.get(a) ?? []), item]);
    }
  }
  for (const r of REGISTRY) {
    const a = r.address.toLowerCase();
    tokens.set(a, tokenPill('token_list', perToken.get(a) ?? [], asOf));
  }
  return { tokens, issuerItems, asOf, note: null };
}

function multiplierPills(mult: MultiplierInput | null, curated: RobinhoodCurated): { tokens: Map<string, Pill>; asOf: PillAsOf; note: string | null } {
  const tokens = new Map<string, Pill>();
  if (mult === null || mult.verdicts === null) {
    const note = mult?.note ?? 'not checked yet';
    for (const r of REGISTRY) tokens.set(r.address.toLowerCase(), greyPill('multiplier', note, mult?.asOf ?? null));
    return { tokens, asOf: mult?.asOf ?? null, note };
  }
  const byToken = new Map(mult.verdicts.map((v) => [v.token.toLowerCase(), v]));
  for (const r of REGISTRY) {
    const a = r.address.toLowerCase();
    const items = (byToken.get(a)?.changes ?? []).map((c) => changeItem(c, r.ticker)).filter((i): i is PillItem => i !== null);
    tokens.set(a, applyOpenQuestions(tokenPill('multiplier', items, mult.asOf), 'robinhood', curated.questions));
  }
  return { tokens, asOf: mult.asOf, note: null };
}

export function robinhoodPills(data: ComparisonData, mult: MultiplierInput | null, now: Date, curated: RobinhoodCurated = CURATED): ReturnType<PillEvaluator> {
  const supply = supplyPills(data);
  const minters = mintersPills(data, curated);
  const list = tokenListPills(data, now);
  const multiplier = multiplierPills(mult, curated);
  const actionsNote = 'not checked yet';

  const tokens = new Map<string, Pills>();
  for (const r of REGISTRY) {
    const a = r.address.toLowerCase();
    tokens.set(a, {
      supply: supply.tokens.get(a)!,
      minters: minters.tokens.get(a)!,
      multiplier: multiplier.tokens.get(a)!,
      token_list: list.tokens.get(a)!,
      issuer_actions: greyPill('issuer_actions', actionsNote),
    });
  }
  const all = [...tokens.values()];
  const roll = (n: PillName, asOf: PillAsOf, note: string | null, issuerItems: PillItem[] = []): Pill => {
    const p = rollUp(n, all.map((t) => t[n]), BASIS[n], asOf, issuerItems);
    return { ...p, note };
  };
  const issuer: Pills = {
    supply: roll('supply', supply.asOf, null),
    minters: roll('minters', minters.asOf, minters.note),
    multiplier: multiplier.note !== null ? { ...greyPill('multiplier', multiplier.note, multiplier.asOf), total: all.length } : roll('multiplier', multiplier.asOf, null),
    token_list: list.note !== null ? { ...greyPill('token_list', list.note, list.asOf), total: all.length } : roll('token_list', list.asOf, null, list.issuerItems),
    issuer_actions: { ...greyPill('issuer_actions', actionsNote), total: all.length },
  };
  for (const n of PILL_NAMES) if (!issuer[n]) throw new Error(`robinhood pills: ${n} missing`);
  return { issuer, tokens };
}
