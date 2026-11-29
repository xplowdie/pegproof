/**
 * Who holds each issuer's keys (spec 2026-11-27 pages round, control visual "C"): every holder of the
 * four powers in the issuer's facts, grouped by address across chains, and the one line the small
 * tiles carry. Supply is a check, not a power, so it has no holder. Only `holders` count: a limit's
 * changers and a proxy holder's upgrader are read with the answer but are not the power itself.
 */
import { DESIGN_QUESTIONS, type DesignQuestion, type IssuerFacts } from './issuer-facts.js';
import type { Holder } from './control.js';

export interface HolderGroup {
  /** Lower case. */
  address: string;
  kind: Holder['kind'];
  threshold: number | null;
  delay_s: number | null;
  /** Ascending. */
  chain_ids: number[];
  /** In DESIGN_QUESTIONS order. */
  questions: DesignQuestion[];
  /** Sorted, unique. */
  roles: string[];
  /** A proxy holder's upgrader, as read with the answer (the first one seen). */
  upgrader?: Holder['upgrader'];
}

export function holderGroups(facts: IssuerFacts): HolderGroup[] {
  if (!facts.answers) return [];
  const by = new Map<string, HolderGroup>();
  for (const q of DESIGN_QUESTIONS) {
    for (const h of facts.answers[q].holders) {
      const address = h.address.toLowerCase();
      const g = by.get(address) ?? { address, kind: h.kind, threshold: h.threshold, delay_s: h.delay_s, chain_ids: [], questions: [], roles: [] };
      if (!g.questions.includes(q)) g.questions.push(q);
      if (!g.chain_ids.includes(h.chain_id)) g.chain_ids.push(h.chain_id);
      if (!g.roles.includes(h.role)) g.roles.push(h.role);
      if (h.upgrader && !g.upgrader) g.upgrader = h.upgrader;
      by.set(address, g);
    }
  }
  const first = (g: HolderGroup) => DESIGN_QUESTIONS.indexOf(g.questions[0]!);
  return [...by.values()]
    .map((g) => ({ ...g, chain_ids: [...g.chain_ids].sort((a, b) => a - b), roles: [...g.roles].sort() }))
    .sort((a, b) => b.questions.length - a.questions.length || first(a) - first(b) || (a.address < b.address ? -1 : 1));
}

const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six'];
const inWords = (n: number) => WORDS[n] ?? String(n);

/** A key's kind in words; an address whose type was not read is never a "key". */
function subject(g: HolderGroup): string {
  if (g.kind === 'multisig') return `A multisig needing ${g.threshold} signature${g.threshold === 1 ? '' : 's'}`;
  if (g.kind === 'timelock') return `A timelock with a ${Math.round((g.delay_s ?? 0) / 3600)}-hour delay`;
  return 'One key';
}

export function holderLine(groups: readonly HolderGroup[]): string {
  if (groups.length === 0) return 'Holders not read yet.';
  const keys = groups.filter((g) => g.kind !== 'unknown' && g.questions.length >= 2);
  if (keys.length === 0) return groups.length === 1 ? 'One holder.' : `${groups.length} holders; no key holds two powers.`;
  const [top, ...rest] = keys;
  const head = `${subject(top!)} holds ${inWords(top!.questions.length)} powers`;
  if (rest.length === 0) return `${head}.`;
  if (rest.length === 1) return `${head}; another holds ${inWords(rest[0]!.questions.length)}.`;
  const n = rest[0]!.questions.length;
  return rest.every((g) => g.questions.length === n)
    ? `${head}; ${inWords(rest.length)} more hold ${inWords(n)} each.`
    : `${head}; ${inWords(rest.length)} more hold two or more.`;
}

/** One card of "Who holds the keys": a holder with several powers, or holders of one power merged. */
export interface HolderCard {
  title: string;
  questions: DesignQuestion[];
  holders: HolderGroup[];
}

const CAPITAL = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const capital = (n: number) => CAPITAL[n] ?? String(n);

/** Who can replace a proxy holder's code, by that upgrader's kind. */
export const REPLACED_BY: Record<Holder['kind'], string> = { eoa: 'one key', multisig: 'a multisig', timelock: 'a timelock', unknown: 'a contract not read yet' };

/** A card's subject for one holder; an address whose type was not read is never called a key, but a proxy
 * whose upgrader was read is a contract, and the title says who can replace its code. */
export function cardSubject(g: HolderGroup): string {
  if (g.kind === 'unknown') return g.upgrader ? `A contract whose code ${REPLACED_BY[g.upgrader.kind]} can replace` : 'An address, type not read';
  return subject(g);
}

/** The subject for n holders of one kind. */
function plural(g: HolderGroup, n: number): string {
  if (g.kind === 'multisig') return `${capital(n)} multisigs needing ${g.threshold} signature${g.threshold === 1 ? '' : 's'}`;
  if (g.kind === 'timelock') return `${capital(n)} timelocks with a ${Math.round((g.delay_s ?? 0) / 3600)}-hour delay`;
  if (g.kind === 'unknown') return `${capital(n)} addresses, type not read`;
  return `${capital(n)} single keys`;
}

export function cardGroups(groups: readonly HolderGroup[]): HolderCard[] {
  const multi = groups
    .filter((g) => g.questions.length >= 2)
    // The chips name the powers: the title says only who holds them.
    .map((g): HolderCard => ({ title: cardSubject(g), questions: [...g.questions], holders: [g] }));
  const singles = new Map<string, HolderGroup[]>();
  for (const q of DESIGN_QUESTIONS)
    for (const g of groups.filter((x) => x.questions.length === 1 && x.questions[0] === q)) {
      const key = `${q}|${g.kind}|${g.threshold}|${g.delay_s}`;
      singles.set(key, [...(singles.get(key) ?? []), g]);
    }
  const merged = [...singles.values()].map((hs): HolderCard => ({ title: hs.length === 1 ? cardSubject(hs[0]!) : plural(hs[0]!, hs.length), questions: [...hs[0]!.questions], holders: hs }));
  return [...multi, ...merged];
}
