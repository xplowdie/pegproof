/**
 * Renders the Markdown subset METHODOLOGY.md and FINDINGS.md use — headings (# to ###, with ids), paragraphs,
 * "-" and "1." lists with indented continuation lines, pipe tables, inline `code`, **bold**,
 * [links](url) and <details> folds — and escapes everything else. A small, tested renderer instead of a dependency:
 * the input is two files in this repository, and api/test/markdown.test.ts fails if it ever leaves
 * syntax unrendered.
 *
 * A link becomes an anchor only when its URL is http(s) or site-relative ("/path", "#fragment");
 * any other scheme (javascript:, data:, ...) and protocol-relative URLs ("//host", "/\host") render
 * as the link text alone. A URL that contains a code span is not a link at all and stays literal
 * text. Link text and URL are both escaped.
 */
import { escapeHtml, unescapeHtml } from './html.js';

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function safeHref(url: string): string | null {
  const u = url.trim();
  if (/^https?:\/\/[^\s]+$/i.test(u)) return u;
  // "//host" and "/\host" are protocol-relative to a browser, so a leading "/" must not be
  // followed by another slash or a backslash.
  if (/^(\/(?![\/\\])|#)[^\s]*$/.test(u)) return u;
  return null;
}

/** Control characters used as slot markers below must never come from the input itself. */
function stripSlotMarkers(text: string): string {
  return text.replace(/[\u0000-\u0002]/g, '');
}

/** Code spans and links are lifted out into numbered slots first, so neither can be reformatted
 * by a later rule: code content is never formatted, and bold applies only to the text between
 * slots or inside a link's own label, so tags always nest (METHODOLOGY.md has
 * **`state_as_of_block` / `state_as_of_time`**, and bold may wrap a whole link). Text is escaped
 * before links are matched, so a URL is checked after unescaping and written back escaped. A URL
 * may hold one level of balanced parentheses. */
function inline(raw: string): string {
  const codes: string[] = [];
  const links: string[] = [];
  const slotted = stripSlotMarkers(raw).replace(/`([^`]*)`/g, (_m, c: string) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  const bold = (t: string) => t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  const withLinks = escapeHtml(slotted).replace(
    /\[([^\]]+)\]\(((?:[^()\s\u0000-\u0002]|\([^()\s\u0000-\u0002]*\))*)\)/g,
    (_m, label: string, escapedUrl: string) => {
      const href = safeHref(unescapeHtml(escapedUrl));
      links.push(href === null ? bold(label) : `<a href="${escapeHtml(href)}">${bold(label)}</a>`);
      return `\u0001${links.length - 1}\u0001`;
    }
  );
  return bold(withLinks)
    .replace(/\u0001(\d+)\u0001/g, (_m, n: string) => links[Number(n)])
    .replace(/\u0000(\d+)\u0000/g, (_m, n: string) => `<code>${escapeHtml(codes[Number(n)])}</code>`);
}

/** Splits a table row on "|" outside code spans. */
function splitCells(row: string): string[] {
  const hidden = row.replace(/`[^`]*`/g, (m) => m.replace(/\|/g, '\u0002'));
  return hidden
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim().replace(/\u0002/g, '|'));
}

const HEADING = /^(#{1,3})\s+(.*)$/;
const BULLET = /^- /;
const NUMBERED = /^\d+\. /;
const BLOCK_START = /^(#{1,3}\s|\||- |\d+\. )/;
/** A fold, in the one form GitHub also renders: "<details>", then "<summary>…</summary>" on the next
 * line, the markdown, then "</details>". Any other HTML stays escaped text. */
const FOLD_LINE = /^<\/?details>$/;
const SUMMARY = /^<summary>(.*)<\/summary>$/;

/** A short cell that starts with a figure stays on one line, so a table's numbers line up. */
const isFigure = (cell: string) => cell.length <= 24 && /^[+\-−]?\$?\d/.test(cell);

export function renderMarkdown(md: string): string {
  const lines = stripSlotMarkers(md).replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  let folded = false;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }
    if (FOLD_LINE.test(line.trim())) {
      const summary = SUMMARY.exec((lines[i + 1] ?? '').trim());
      if (line.trim() === '<details>' && summary && !folded) {
        out.push(`<details class="fold"><summary class="fold-h">${inline(summary[1]!)}</summary>\n<div class="fold-body">`);
        folded = true;
        i += 2;
      } else if (line.trim() === '</details>' && folded) {
        out.push('</div></details>');
        folded = false;
        i++;
      } else {
        out.push(`<p>${inline(line.trim())}</p>`);
        i++;
      }
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      const level = h[1].length;
      const text = h[2].trim();
      out.push(`<h${level} id="${slugify(text)}">${inline(text)}</h${level}>`);
      i++;
      continue;
    }
    if (line.startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].startsWith('|')) {
        rows.push(splitCells(lines[i]));
        i++;
      }
      const [head, , ...body] = rows;
      out.push(
        `<div class="table-scroll"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body
          .map((r) => `<tr>${r.map((c) => `<td${isFigure(c) ? ' class="num"' : ''}>${inline(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`
      );
      continue;
    }
    if (BULLET.test(line) || NUMBERED.test(line)) {
      const marker = BULLET.test(line) ? BULLET : NUMBERED;
      const items: string[] = [];
      while (i < lines.length && lines[i].trim() !== '') {
        if (marker.test(lines[i])) items.push(lines[i].replace(marker, ''));
        else if (/^\s+\S/.test(lines[i]) && items.length > 0) items[items.length - 1] += ' ' + lines[i].trim();
        else break;
        i++;
      }
      const tag = marker === BULLET ? 'ul' : 'ol';
      out.push(`<${tag}>${items.map((it) => `<li>${inline(it)}</li>`).join('')}</${tag}>`);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() !== '' && !BLOCK_START.test(lines[i]) && !FOLD_LINE.test(lines[i].trim())) {
      para.push(lines[i].trim());
      i++;
    }
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  if (folded) out.push('</div></details>');
  return out.join('\n');
}
