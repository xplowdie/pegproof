/**
 * /compare: the issuers' lists side by side. Every stock is a row and every issuer with a list a
 * column; each column says how many stocks it lists and where the list comes from. The overlap
 * chips are the comparison and filter the rows; the full table is in the HTML, so it reads without
 * JavaScript, and the script only hides rows.
 */
import type { ControlRow } from '../comparison.js';
import type { Mark } from '../control.js';
import { holderLineOf } from '../stock-view.js';
import { marketLine, NO_LIST } from './control-home.js';
import { renderControlLegend } from './control.js';
import { renderAnswersFold, renderTileHead, renderTiles } from './control-tiles.js';
import { money } from './home-page.js';
import { monoClass } from './theme.js';
import type { ListsCell, ListsRow, ListsTable } from '../stock-lists.js';
import { escapeHtml, renderLayout, SIDEBAR_ISSUERS } from './layout.js';
import { CHAIN_NAMES } from './token-page.js';

const n = (x: number) => x.toLocaleString('en-US');

/** One issuer as the stock page shows a version: name, where and value; the five small tiles; who
 * holds the keys in one line; the five answers one tap away. */
function renderIssuerRow(r: ControlRow): string {
  const mono = SIDEBAR_ISSUERS.find((i) => i.href === `/${r.id}`)?.mono ?? r.name.charAt(0);
  const where = r.value ? `${r.where}, ${money(r.value.usd)} on-chain` : r.where;
  return `<li class="version" data-issuer="${r.id}">
<div class="sc-head"><span class="${monoClass(r.id)}" aria-hidden="true">${escapeHtml(mono)}</span><p><b><a href="${escapeHtml(r.page)}">${escapeHtml(r.name)}</a></b><br><span class="sc-chains">${escapeHtml(where)}</span></p></div>
${renderTiles(r.slices ?? [])}${r.slices ? '' : `\n<p class="muted">${escapeHtml(NO_LIST)}</p>`}
<p class="holder-line">${escapeHtml(holderLineOf(r.id))}</p>${r.slices ? `\n${renderAnswersFold(r.slices, r.name)}` : ''}
</li>`;
}

/** /compare's issuer block (spec 2026-11-27 pages round): the five issuers in value order, each with
 * the small tiles every page but the home uses, two by two on a wide screen. */
export function renderIssuerTiles(rows: readonly ControlRow[]): string {
  const marks: Mark[] = rows.flatMap((r) => (r.slices ? r.slices.map((s) => s.mark) : ['grey' as const]));
  return `<section id="control" class="iss-tiles" aria-labelledby="control-h">
<h2 id="control-h">Who controls each issuer's tokens</h2>
<div class="ct-heads">${renderTileHead()}${renderTileHead()}</div>
<ol class="versions">
${rows.map(renderIssuerRow).join('\n')}
</ol>
<p class="muted small">${marketLine(rows)}</p>
${renderControlLegend(marks)}
</section>`;
}
/** Short chain names for the cells (1,357 rows): the legend under the table spells them out. */
const CHAIN_SHORT: Record<number, string> = { 1: 'ETH', 56: 'BNB', 4663: 'RHC', 8453: 'Base' };
const chainShort = (id: number) => CHAIN_SHORT[id] ?? `chain ${id}`;

function renderCell(row: ListsRow, issuer: string, cell: ListsCell | undefined): string {
  // An empty cell stays empty in the HTML (1,357 rows); the stylesheet draws its dash.
  if (!cell) return '<td></td>';
  const chains = escapeHtml(cell.chain_ids.map(chainShort).join(' '));
  if (!row.linked) return `<td title="${escapeHtml(cell.symbol)}">${chains}</td>`;
  return `<td><a href="/t/${escapeHtml(row.key)}#${escapeHtml(issuer)}" title="${escapeHtml(cell.symbol)}">${chains}</a></td>`;
}

function renderRow(t: ListsTable, r: ListsRow): string {
  const issuers = t.columns.filter((c) => r.cells[c.issuer]).map((c) => c.issuer);
  const chains = [...new Set(Object.values(r.cells).flatMap((c) => c!.chain_ids))].sort((a, b) => a - b);
  // The row shows its ticker and name; the filter reads them from the cell (LISTS_SCRIPT), so the
  // attribute carries only the ISIN. Halves the attribute on 1,387 rows: /compare stays under 500,000.
  const search = (r.isin ?? '').toLowerCase();
  return `<tr data-key="${escapeHtml(r.key)}" data-search="${escapeHtml(search)}" data-issuers="${issuers.join(' ')}" data-chains="${chains.join(' ')}"><th scope="row">${r.linked ? `<a href="/t/${escapeHtml(r.key)}">${escapeHtml(r.ticker)}</a>` : escapeHtml(r.ticker)} <span>${escapeHtml(r.name)}</span></th>${t.columns.map((c) => renderCell(r, c.issuer, r.cells[c.issuer])).join('')}</tr>`;
}

/** Filters the rows by the search text, the active overlap chip and the active chain chip. */
const LISTS_SCRIPT = `(function () {
  var input = document.getElementById('lists-filter');
  var table = document.getElementById('lists');
  if (!input || !table) return;
  var rows = table.tBodies[0].rows;
  var texts = Array.prototype.map.call(rows, function (r) { return (r.cells[0].textContent + ' ' + (r.getAttribute('data-search') || '')).toLowerCase(); });
  var shown = document.getElementById('lists-shown');
  var cols = (table.getAttribute('data-columns') || '').split(' ');
  var state = { q: '', overlap: 'all', chain: '' };
  input.hidden = false;
  function has(r, i) { return (' ' + r.getAttribute('data-issuers') + ' ').indexOf(' ' + i + ' ') !== -1; }
  function overlapOk(r) {
    var o = state.overlap;
    if (o === 'all') return true;
    if (o === 'every') return cols.every(function (i) { return has(r, i); });
    var kind = o.split(':')[0], who = (o.split(':')[1] || '').split('+');
    if (kind === 'both') return has(r, who[0]) && has(r, who[1]);
    if (kind === 'only') return has(r, who[0]) && cols.every(function (i) { return i === who[0] || !has(r, i); });
    return true;
  }
  function chainOk(r) { return state.chain === '' || (' ' + r.getAttribute('data-chains') + ' ').indexOf(' ' + state.chain + ' ') !== -1; }
  function apply() {
    var k, r, ok, count = 0;
    for (k = 0; k < rows.length; k++) {
      r = rows[k];
      ok = (state.q === '' || texts[k].indexOf(state.q) !== -1) && overlapOk(r) && chainOk(r);
      r.hidden = !ok;
      if (ok) count++;
    }
    if (shown) shown.textContent = 'Showing ' + count.toLocaleString('en-US') + ' of ' + rows.length.toLocaleString('en-US');
  }
  function group(attr, key) {
    var buttons = document.querySelectorAll('[' + attr + ']');
    Array.prototype.forEach.call(buttons, function (b) {
      b.addEventListener('click', function () {
        var v = b.getAttribute(attr);
        state[key] = key === 'chain' && state.chain === v ? '' : v;
        Array.prototype.forEach.call(buttons, function (x) { x.setAttribute('aria-pressed', String(x.getAttribute(attr) === state[key])); });
        apply();
      });
    });
  }
  input.addEventListener('input', function () { state.q = input.value.trim().toLowerCase(); apply(); });
  group('data-overlap', 'overlap');
  group('data-chain', 'chain');
})();`;

export function renderComparePage(t: ListsTable, rows: readonly ControlRow[] = []): string {
  const chip = (o: ListsTable['overlaps'][number]) =>
    `<button type="button" class="chip" data-overlap="${escapeHtml(o.id)}" aria-pressed="${o.id === 'all'}">${escapeHtml(o.label)} <b>${n(o.count)}</b></button>`;
  // With four columns the six pairs go behind "More", so the row of chips stays short.
  const pairsHidden = t.columns.length > 3;
  const chips =
    t.overlaps.filter((o) => !(pairsHidden && o.mode === 'both')).map(chip).join('') +
    (pairsHidden ? `<details class="more-chips"><summary>More</summary>${t.overlaps.filter((o) => o.mode === 'both').map(chip).join('')}</details>` : '');
  const checked = t.columns.filter((c) => c.issuer === 'robinhood' || c.issuer === 'coinbase').map((c) => `${escapeHtml(c.name)}&#39;s`);
  const chainIds = [...new Set(t.rows.flatMap((r) => Object.values(r.cells).flatMap((c) => c!.chain_ids)))].sort((a, b) => a - b);
  const chainChips = chainIds.map((id) => `<button type="button" class="chip" data-chain="${id}" aria-pressed="false">${escapeHtml(CHAIN_NAMES[id] ?? `chain ${id}`)}</button>`).join('');
  const head = t.columns.map((c) => `<th scope="col">${escapeHtml(c.name)}<span class="muted">${n(c.count)}, ${escapeHtml(c.source)}</span></th>`).join('');
  const body = `<h1>Compare the issuers&#39; lists</h1>
${rows.length ? renderIssuerTiles(rows) : ''}
<h2 id="lists-h">Every stock and which issuers list it</h2>
<p class="muted">${n(t.total)} stocks are tokenized by at least one issuer pegproof reads.</p>
<div class="chips lists-chips" role="group" aria-label="Which stocks">${chips}</div>
<div class="lists-tools"><label class="sr" for="lists-filter">Stock, ticker or ISIN</label><input id="lists-filter" type="search" placeholder="Stock, ticker or ISIN" autocomplete="off" spellcheck="false" hidden>
<span class="chips" role="group" aria-label="Chain">${chainChips}</span></div>
<p class="muted" id="lists-shown">Showing ${n(t.total)} of ${n(t.total)}</p>
<div class="table-scroll"><table class="lists" id="lists" data-columns="${t.columns.map((c) => c.issuer).join(' ')}"><thead><tr><th scope="col">Stock</th>${head}</tr></thead><tbody>
${t.rows.map((r) => renderRow(t, r)).join('\n')}
</tbody></table></div>
<p class="muted">${chainIds
    .map((id) => {
      const name = CHAIN_NAMES[id] ?? `chain ${id}`;
      return chainShort(id) === name ? escapeHtml(name) : `${chainShort(id)} ${escapeHtml(name)}`;
    })
    .join(', ')}.</p>
<p class="muted">${escapeHtml(t.withoutList.join(', '))} publishes no address list. Each issuer lists its own tokens; pegproof checks the supply of ${checked.join(' and ')} tokens; the others are listed, not checked yet. <a href="/compare.csv">Download CSV</a></p>`;
  return renderLayout("pegproof — compare the issuers' lists", body, { script: LISTS_SCRIPT });
}
