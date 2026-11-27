/**
 * The five questions pegproof asks every issuer, and the rules that colour each answer (spec
 * 2026-11-10-site-redesign, A6). Pure: the evidence is curated (curated/issuer-facts), the live
 * states come from the checks' pills, and the colour is computed here, never typed by hand.
 */
import type { Pill } from './pills.js';

export type QuestionId = 'create' | 'change' | 'freeze' | 'multiplier' | 'supply';

/** In rosette order: the slices run clockwise from the top. */
export const QUESTIONS: readonly { id: QuestionId; text: string }[] = [
  { id: 'create', text: 'Who can create tokens?' },
  { id: 'change', text: 'Can the contract be changed?' },
  { id: 'freeze', text: 'Can tokens be frozen or taken?' },
  { id: 'multiplier', text: 'Who sets the multiplier?' },
  { id: 'supply', text: 'Does supply match history?' },
];

export type Mark = 'green' | 'orange' | 'open' | 'red' | 'grey';

/** Every mark in words: a colour is never the only signal. */
export const MARK_WORDS: Record<Mark, string> = {
  green: 'protected, or not possible',
  orange: 'one key',
  open: 'open question',
  red: 'exception',
  grey: 'not read yet',
};

/** Supply is measured, not designed: its states say whether it matches. */
const SUPPLY_WORDS: Partial<Record<Mark, string>> = { green: 'matches', red: 'does not match', grey: 'not checked yet' };

/** A state in words for one question. */
export function markWords(question: QuestionId, mark: Mark): string {
  return (question === 'supply' ? SUPPLY_WORDS[mark] : undefined) ?? MARK_WORDS[mark];
}

/** A key at the end of a chain of control, as read: who can act, and how. */
export interface Holder {
  address: string;
  chain_id: number;
  role: string;
  kind: 'eoa' | 'multisig' | 'timelock' | 'unknown';
  /** A multisig's signatures required. */
  threshold: number | null;
  /** A timelock's minimum delay, in seconds. */
  delay_s: number | null;
  /** A holder that is an upgradeable proxy: who can replace its code (its UPGRADER_ROLE) and who
   * can name another (its DEFAULT_ADMIN_ROLE), read from its own role events. */
  upgrader?: { address: string; kind: 'eoa' | 'multisig' | 'timelock' | 'unknown'; admin: string | null };
}

/** One design question as read from the contracts. */
export interface ControlEvidence {
  /** false: the contracts cannot do it at all. null: not read yet. */
  possible: boolean | null;
  holders: Holder[];
  /** A limit on the action (an allowance, a rate limit, a cap) and who can change it. */
  limit: { text: string; changers: Holder[] } | null;
}

const isProtected = (h: Holder): boolean =>
  (h.kind === 'multisig' && (h.threshold ?? 0) >= 2) || (h.kind === 'timelock' && (h.delay_s ?? 0) > 0);

/** A timelock delay in the largest unit that states it exactly ("2-day", "90-minute"): rounding
 * up would overstate the protection. */
function delayWords(s: number): string {
  if (s % 86_400 === 0) return `${s / 86_400}-day`;
  if (s % 3_600 === 0) return `${s / 3_600}-hour`;
  if (s % 60 === 0) return `${s / 60}-minute`;
  return `${s}-second`;
}

/**
 * The answer in two or three words for a table cell; the sentence and its sources stay in the
 * disclosure. What the checks saw comes first; then what the contracts allow.
 */
export function shortAnswer(e: ControlEvidence, mark: Mark): string {
  if (mark === 'open') return 'Open question';
  if (mark === 'red') return 'Exception';
  if (e.possible === false) return 'Not possible';
  if (e.possible === null || e.holders.length === 0 || mark === 'grey') return 'Not read yet';
  if (mark === 'orange') return 'One key';
  if (e.holders.every(isProtected)) {
    const delays = e.holders.filter((h) => h.kind === 'timelock').map((h) => h.delay_s ?? 0);
    if (delays.length > 0) return `${delayWords(Math.min(...delays))} timelock`;
    const thresholds = e.holders.filter((h) => h.kind === 'multisig').map((h) => h.threshold ?? 0);
    if (thresholds.length > 0) return `${Math.min(...thresholds)} signatures`;
  }
  return 'Limited';
}

/**
 * Green when the action is impossible, or every key that can do it is protected (a multisig of 2 or
 * more, a timelock with a delay), or a limit stands in the way that only protected keys can change.
 * A limit one key can raise at once does not count (maintainer, 11-10). One known unprotected key makes it
 * orange even if another holder is not read yet, unless a limit stands in the way whose changers are
 * not read (it could still be protected): then, as for anything not read, grey, never green.
 */
export function designMark(e: ControlEvidence): 'green' | 'orange' | 'grey' {
  if (e.possible === null) return 'grey';
  if (e.possible === false) return 'green';
  if (e.holders.length === 0) return 'grey';
  const limitRead = e.limit !== null && e.limit.changers.length > 0 && !e.limit.changers.some((h) => h.kind === 'unknown');
  const unknownHolder = e.holders.some((h) => h.kind === 'unknown');
  // A protected limit binds the known keys that go through it; an unread holder may not, so the answer is grey until it is read.
  if (limitRead && e.limit!.changers.every(isProtected)) return unknownHolder ? 'grey' : 'green';
  const oneKey = e.holders.some((h) => h.kind !== 'unknown' && !isProtected(h));
  if (oneKey) return e.limit !== null && !limitRead ? 'grey' : 'orange';
  if (unknownHolder) return 'grey';
  return 'green';
}

/** What a check saw: exceptions make it red, open questions open; otherwise nothing to add. */
export function liveMark(p: Pill | null): 'red' | 'open' | null {
  if (!p) return null;
  if (p.red > 0) return 'red';
  if (p.open > 0) return 'open';
  return null;
}

/** What pegproof saw wins over what the contracts allow. */
export function sliceMark(design: Mark, live: 'red' | 'open' | null): Mark {
  return live ?? design;
}

const SERIOUS: readonly Mark[] = ['red', 'open', 'orange', 'green', 'grey'];

/** The most serious of several marks (chains, contract groups, tokens); grey when there are none. */
export function worstMark(marks: readonly Mark[]): Mark {
  return SERIOUS.find((m) => marks.includes(m)) ?? 'grey';
}
