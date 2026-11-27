/**
 * The five small control tiles (spec 2026-11-27 pages round, control visual "A"): the five questions
 * always in the same order, each tile the answer's mark (colour plus sign, so it reads without colour),
 * its sentence on hover and in a fold for touch. Every page but the home uses them. Class names use the
 * theme's tokens (match, onekey, open, differs, grey), never "red" (the stock block's rule).
 */
import { markWords, QUESTIONS, type Mark, type QuestionId } from '../control.js';
import { renderControlMark } from './control.js';
import { escapeHtml, possessive } from './layout.js';

export interface Tile {
  question: QuestionId;
  mark: Mark;
  /** One short sentence: the tile's title and its line in the fold. */
  summary: string;
  /** Two or three words. */
  short: string;
}

export const TILE_LABELS: Record<QuestionId, string> = { create: 'Who mints', change: 'Code change', freeze: 'Freeze', multiplier: 'Multiplier', supply: 'Supply' };

const TOKEN: Record<Mark, string> = { green: 'match', orange: 'onekey', open: 'open', red: 'differs', grey: 'grey' };

/** The given tiles in question order; a question with no tile is grey, not read yet. */
function inOrder(tiles: readonly Tile[]): Tile[] {
  return QUESTIONS.map((q) => tiles.find((t) => t.question === q.id) ?? { question: q.id, mark: 'grey' as const, summary: 'Not read yet.', short: 'Not read yet' });
}

export function renderTileHead(): string {
  return `<div class="ct-row ct-head" aria-hidden="true">${QUESTIONS.map((q) => `<span>${escapeHtml(TILE_LABELS[q.id])}</span>`).join('')}</div>`;
}

export function renderTiles(tiles: readonly Tile[]): string {
  const cells = inOrder(tiles).map(
    (t) =>
      `<span class="ct ct-${TOKEN[t.mark]}" title="${escapeHtml(t.summary)}">${renderControlMark(t.mark)}<span class="sr">${escapeHtml(TILE_LABELS[t.question])}: ${escapeHtml(markWords(t.question, t.mark))}.</span></span>`
  );
  return `<div class="ct-row">${cells.join('')}</div>`;
}

export function renderAnswersFold(tiles: readonly Tile[], name: string): string {
  const items = inOrder(tiles).map((t) => `<li><b>${escapeHtml(TILE_LABELS[t.question])}:</b> ${escapeHtml(t.short)}. ${escapeHtml(t.summary)}</li>`);
  return `<details class="ct-why"><summary>${escapeHtml(`${possessive(name)} five answers`)}</summary><ul>${items.join('')}</ul></details>`;
}

/** The issuer page's five tiles: the question, the mark and the answer's two or three words. */
export function renderLargeTiles(tiles: readonly Tile[]): string {
  const cells = inOrder(tiles).map(
    (t) =>
      `<div class="ctg ct-${TOKEN[t.mark]}"><span class="ctg-q">${escapeHtml(TILE_LABELS[t.question])}</span>${renderControlMark(t.mark)}<span class="ctg-a">${escapeHtml(t.short)}</span><span class="sr">${escapeHtml(TILE_LABELS[t.question])}: ${escapeHtml(markWords(t.question, t.mark))}.</span></div>`
  );
  return `<div class="ct-large">${cells.join('')}</div>`;
}

/** The theme token a mark's tile uses (match, onekey, open, differs, grey). */
export const tileToken = (m: Mark): string => TOKEN[m];
