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
