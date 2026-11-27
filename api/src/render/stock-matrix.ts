/**
 * The home page's "Most tokenized stocks" list and its dot matrix: one stock, every issuer that
 * tokenizes it (spec 2026-11-26-home-first-screen, the maintainer's pick "5C"). Each dot is that issuer's
 * answer, the same slice its card shows, with the answer's words for screen readers and on hover.
 * The tabs are radio inputs: no script.
 */
import type { ControlRow } from '../comparison.js';
import { QUESTIONS, markWords, type QuestionId } from '../control.js';
import type { IssuerId } from '../pill-types.js';
import type { MostIssuers, TopStock } from '../top-stocks.js';
import { renderControlLegend, renderControlMark } from './control.js';
import { escapeHtml } from './layout.js';
import { monoClass } from './theme.js';

const MONO: Record<IssuerId, string> = { robinhood: 'R', xstocks: 'x', ondo: 'O', coinbase: 'C', bstocks: 'b' };
const NAMES: Record<IssuerId, string> = { robinhood: 'Robinhood', coinbase: 'Coinbase', ondo: 'Ondo', xstocks: 'xStocks', bstocks: 'bStocks' };
const ROW_WORDS: Record<QuestionId, string> = { create: 'Who mints', change: 'Code change', freeze: 'Freeze', multiplier: 'Multiplier', supply: 'Supply adds up' };

const mono = (i: IssuerId) => `<span class="${monoClass(i)}" title="${NAMES[i]}" aria-hidden="true">${MONO[i]}</span>`;

const COUNT_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six'];

/** "41 stocks have tokens from all five issuers", then the well-known examples (not a ranking). */
export function renderTopStocks(top: readonly TopStock[], total: number, most: MostIssuers): string {
  const items = top
    .map((s) => `<li><a href="/t/${escapeHtml(s.key)}"><b>${escapeHtml(s.ticker)}</b> ${escapeHtml(s.name)}</a><span class="top-iss">${s.issuers.map(mono).join('')}<span class="sr">${escapeHtml(s.issuers.map((i) => NAMES[i]).join(', '))}</span></span></li>`)
    .join('');
  const word = COUNT_WORDS[most.issuers] ?? String(most.issuers);
  const from = most.issuers === Object.keys(NAMES).length ? `all ${word}` : word;
  return `<section id="top" aria-labelledby="top-h">
<h2 id="top-h">${most.count.toLocaleString('en-US')} stock${most.count === 1 ? ' has' : 's have'} tokens from ${from} issuer${most.issuers === 1 ? '' : 's'}</h2>
<p class="muted small">Well-known examples and who tokenizes each:</p>
<ul class="top-stocks">${items}</ul>
<p><a href="/compare">All ${total.toLocaleString('en-US')} stocks</a></p>
</section>`;
}

function cell(rows: readonly ControlRow[], issuer: IssuerId, q: QuestionId): string {
  const s = rows.find((r) => r.id === issuer)?.slices?.find((x) => x.question === q);
  if (!s) return `<td>${renderControlMark('grey')}<span class="sr">${escapeHtml(NAMES[issuer])}: not read yet</span></td>`;
  return `<td title="${escapeHtml(s.summary)}">${renderControlMark(s.mark)}<span class="sr">${escapeHtml(NAMES[issuer])}, ${escapeHtml(markWords(q, s.mark))}: ${escapeHtml(s.summary)}</span></td>`;
}

function panel(s: TopStock, i: number, rows: readonly ControlRow[]): string {
  const head = s.tokens.map((t) => `<th scope="col">${mono(t.issuer)}${t.page ? `<a href="${escapeHtml(t.page)}">${escapeHtml(t.symbol)}</a>` : escapeHtml(t.symbol)}</th>`).join('');
  const body = QUESTIONS.map((q) => `<tr data-q="${q.id}"><th scope="row">${escapeHtml(ROW_WORDS[q.id])}</th>${s.tokens.map((t) => cell(rows, t.issuer, q.id)).join('')}</tr>`).join('\n');
  return `<div class="mx-panel" id="mxp-${i}"><div class="table-scroll"><table class="mx-table"><caption class="sr">${escapeHtml(s.name)}, every issuer</caption>
<thead><tr><td></td>${head}</tr></thead>
<tbody>
${body}
</tbody></table></div></div>`;
}

export function renderStockMatrix(tabs: readonly TopStock[], rows: readonly ControlRow[]): string {
  if (tabs.length === 0) return '';
  const radios = tabs.map((_, i) => `<input type="radio" name="mx" id="mx-${i}" class="mx-radio"${i === 0 ? ' checked' : ''}>`).join('');
  const labels = tabs.map((s, i) => `<label for="mx-${i}">${escapeHtml(s.name)}</label>`).join('');
  const marks = rows.flatMap((r) => (r.slices ? r.slices.map((s) => s.mark) : ['grey' as const]));
  return `<section id="matrix" aria-labelledby="matrix-h">
<h2 id="matrix-h">One stock, every issuer</h2>
<div class="mx">${radios}<div class="mx-tabs">${labels}</div>
${tabs.map((s, i) => panel(s, i, rows)).join('\n')}
</div>
<p class="muted small">Each mark is the issuer's answer for all its tokens, the same as on its card; hover or tap for the words. A column leads to that issuer's part of the stock's page.</p>
${renderControlLegend(marks)}
</section>`;
}
