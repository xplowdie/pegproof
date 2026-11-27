/**
 * The shared page parts: the small uppercase label, the metric tile and the verdict box. Labels
 * and verdict lines are plain text and escaped here; figures, notes and bodies are HTML the caller
 * has already escaped.
 */
import { escapeHtml } from './layout.js';

/** A left band on a tile or verdict box that states integrity: green when it holds, amber when a
 * finding needs attention. Never red. */
/** ok and warn for the older pages; the st-* states for pages in the status language. */
export type Band = 'ok' | 'warn' | 'st-adds' | 'st-differs' | 'st-unchecked';

export function renderLabel(text: string): string {
  return `<p class="label">${escapeHtml(text)}</p>`;
}

export interface TileOptions {
  /** A stable name for the tile (data-tile), so a page and its tests can point at one tile. */
  key?: string;
  label: string;
  figureHtml: string;
  noteHtml?: string;
  band?: Band;
}

export function renderTile(o: TileOptions): string {
  const cls = o.band ? `tile ${o.band}` : 'tile';
  const key = o.key ? ` data-tile="${escapeHtml(o.key)}"` : '';
  const note = o.noteHtml ? `<p class="tile-note">${o.noteHtml}</p>` : '';
  return `<div class="${cls}"${key}><p class="tile-label">${escapeHtml(o.label)}</p><p class="tile-fig">${o.figureHtml}</p>${note}</div>`;
}

export function renderTiles(tiles: readonly string[]): string {
  return `<div class="tiles">${tiles.join('')}</div>`;
}

export interface VerdictOptions {
  lineText: string;
  band?: Band;
  label?: string;
  bodyHtml?: string;
}

export function renderVerdictBox(o: VerdictOptions): string {
  const cls = o.band ? `verdict ${o.band}` : 'verdict';
  const label = o.label ? ` aria-label="${escapeHtml(o.label)}"` : '';
  return `<section class="${cls}"${label}><p class="verdict-line">${escapeHtml(o.lineText)}</p>${o.bodyHtml ?? ''}</section>`;
}
