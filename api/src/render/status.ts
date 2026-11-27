/**
 * The status language every page shares (spec 2026-11-17): `=` adds up, `≠` differs, `?` open
 * question, an empty dashed square not checked yet (a dash would read as minus between two figures).
 * The sign carries the meaning and the colour repeats it, so
 * a glyph is decorative next to its words. Proof stamps mark a figure read from the chain, in a
 * colour that appears nowhere else (kept apart from every status colour; the mark has its own).
 */
import type { PillState } from '../pills.js';
import { formatAge, formatBlockCount } from './format.js';
import { escapeHtml } from './layout.js';

export type Status = 'adds' | 'differs' | 'open' | 'unchecked';

export const STATUS_GLYPH: Record<Status, string> = { adds: '=', differs: '≠', open: '?', unchecked: '' };
export const STATUS_WORD: Record<Status, string> = { adds: 'Adds up', differs: 'Differs', open: 'Open question', unchecked: 'Not checked yet' };
export const PILL_STATUS: Record<PillState, Status> = { green: 'adds', red: 'differs', open: 'open', grey: 'unchecked' };

export function renderGlyph(s: Status, size: 20 | 30 | 44 = 20): string {
  return `<span class="st st-${s} st-${size}" aria-hidden="true">${STATUS_GLYPH[s]}</span>`;
}

/** The glyph and its words; `words` replaces the state's own when a more exact line exists. */
export function renderStatus(s: Status, words?: string): string {
  return `<span class="st-line st-${s}">${renderGlyph(s)}<span>${escapeHtml(words ?? STATUS_WORD[s])}</span></span>`;
}

/** "read at block 116,453,626, 2 min ago": the block a figure was read at, and how long ago. */
export function renderProofStamp(block: number, time: string | null, now: Date, verb = 'read at'): string {
  const age = time === null ? '' : `, ${formatAge(time, now)}`;
  return stamp(`${verb} block ${formatBlockCount(block)}${age}`);
}

/** The overview's stamp for the full-history check, which compares each token at its own block:
 * "compared at block N" when every token shares one, "at blocks A to B" otherwise, and only the
 * time when the site JSON does not carry the blocks. Empty with neither. */
export function renderCheckStamp(blocks: { from: number; to: number } | null, time: string | null, now: Date): string {
  const age = time === null ? null : formatAge(time, now);
  if (blocks === null) return age === null ? '' : stamp(`compared ${age}`);
  const where = blocks.from === blocks.to ? `block ${formatBlockCount(blocks.from)}` : `blocks ${formatBlockCount(blocks.from)} to ${formatBlockCount(blocks.to)}`;
  return stamp(`compared at ${where}${age === null ? '' : `, ${age}`}`);
}

function stamp(text: string): string {
  return `<p class="proof"><span class="proof-bars" aria-hidden="true"></span>${escapeHtml(text)}</p>`;
}
