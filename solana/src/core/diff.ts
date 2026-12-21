/**
 * What changed between two reads of one mint. A key gained or lost a power, a pause, a hook program
 * set: 'power'. A new or scheduled multiplier: 'multiplier'. The account gone or back. Supply moves
 * are mints and burns, recorded as the keys' uses instead. Pure.
 */
import { asText, MULTIPLIER_FIELDS, POWER_FIELDS, type MintPowers } from './types.js';

export type ChangeKind = 'power' | 'multiplier' | 'missing' | 'back';

export interface PowerChange {
  mint: string;
  kind: ChangeKind;
  field: string | null;
  old: string | null;
  new: string | null;
}

/** `prev` null is the first sight of the mint: not a change. */
export function diffPowers(prev: MintPowers | null, next: MintPowers): PowerChange[] {
  // An unparsed read says nothing about the powers: not a change, in either direction.
  if (!prev || prev.program === 'unparsed' || next.program === 'unparsed') return [];
  const one = (kind: ChangeKind): PowerChange[] => [{ mint: next.mint, kind, field: null, old: null, new: null }];
  if (prev.program === 'missing' && next.program === 'missing') return [];
  if (next.program === 'missing') return one('missing');
  if (prev.program === 'missing') return one('back');
  const out: PowerChange[] = [];
  // A stored read made before the reader had a field: that field's first value is not a change.
  for (const f of POWER_FIELDS) if (f in prev && prev[f] !== next[f]) out.push({ mint: next.mint, kind: 'power', field: f, old: asText(prev[f]), new: asText(next[f]) });
  for (const f of MULTIPLIER_FIELDS) if (prev[f] !== next[f]) out.push({ mint: next.mint, kind: 'multiplier', field: f, old: asText(prev[f]), new: asText(next[f]) });
  return out;
}
