/**
 * The hourly read through the second provider, compared with the first. Who holds a power must match
 * exactly. Multipliers and supply move all the time, so they are compared only for mints whose value
 * did not move between the first provider's two reads around the second one ("moved"). A difference
 * is shown only when it is there again an hour later. Pure.
 */
import { asText, MOVING_FIELDS, POWER_FIELDS, type MintPowers } from './types.js';

export interface Disagreement {
  mint: string;
  field: string;
  primary: string | null;
  second: string | null;
}

/** The mints whose multiplier or supply differ between the first provider's stored read and its new one. */
export function movedMints(stored: ReadonlyMap<string, MintPowers>, read: readonly MintPowers[]): Set<string> {
  return new Set(read.filter((s) => MOVING_FIELDS.some((f) => stored.get(s.mint)?.[f] !== s[f])).map((s) => s.mint));
}

export function compareReads(primary: readonly MintPowers[], second: readonly MintPowers[], moved: ReadonlySet<string>): Disagreement[] {
  const other = new Map(second.map((s) => [s.mint, s]));
  const out: Disagreement[] = [];
  for (const a of primary) {
    const b = other.get(a.mint);
    if (!b || a.program === 'unparsed' || b.program === 'unparsed') continue;
    const fields: readonly (keyof MintPowers)[] = moved.has(a.mint) ? POWER_FIELDS : [...POWER_FIELDS, ...MOVING_FIELDS];
    for (const f of fields) if (a[f] !== b[f]) out.push({ mint: a.mint, field: f, primary: asText(a[f]), second: asText(b[f]) });
  }
  return out;
}

/** The current differences that were also there at the previous check, on the same mint and field
 * (the values may have moved in between). */
export function confirmDisagreements(previous: readonly Disagreement[], current: readonly Disagreement[]): Disagreement[] {
  const seen = new Set(previous.map((d) => `${d.mint} ${d.field}`));
  return current.filter((d) => seen.has(`${d.mint} ${d.field}`));
}
