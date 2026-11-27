/**
 * A closed fold for one section (spec 2026-11-27 pages round): the fold carries the section's anchor,
 * so an old link or a citation still lands on it, and the section inside loses its own copy of the id.
 * No script: <details> opens on its own.
 */
import { escapeHtml } from './layout.js';

export function fold(id: string, summary: string, section: string): string {
  return `<details class="fold" id="${id}"><summary class="fold-h">${escapeHtml(summary)}</summary>\n${section.replace(` id="${id}"`, '')}\n</details>`;
}
