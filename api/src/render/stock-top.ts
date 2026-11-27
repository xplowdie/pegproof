/**
 * The top of a stock's page (`/t/{TICKER}`, board H-stock): the company as the one title, each
 * issuer's version as a card (whole addresses, the five checks, the block they were read at), a
 * rosette per version with its answers in words, and the five questions answer by answer in a
 * disclosure whose cells open to their sentences.
 */
import type { QuestionId } from '../control.js';
import type { StockCard, StockView } from '../stock-view.js';
import { renderControlLegend, renderRosette, renderSliceShort, type Slice } from './control.js';
import { escapeHtml, SIDEBAR_ISSUERS } from './layout.js';
import { renderPillStrip } from './pills.js';
import { PILL_STATUS, renderProofStamp, renderStatus } from './status.js';
import { monoClass } from './theme.js';
import { CHAIN_NAMES } from './token-page.js';

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
/** "Ethereum", "Ethereum and BNB Chain", "Ethereum, BNB Chain and Robinhood Chain". */
const inWords = (xs: readonly string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

export function stockContents(_v: StockView): { id: string; label: string }[] {
  return [
    { id: 'versions', label: 'Versions' },
    { id: 'control', label: 'Who controls each version' },
  ];
}

/** An address, whole (a look-alike can share its first and last characters), linked to its own
 * page: none for Robinhood's (this page is it) or Coinbase's (no address page reads its list). */
function renderAddress(c: StockCard, a: string): string {
  const code = `<code class="sc-addr">${escapeHtml(a)}</code>`;
  return c.primary || c.issuer === 'coinbase' ? code : `<a href="/t/${escapeHtml(a)}">${code}</a>`;
}

function renderCard(c: StockCard, now: Date): string {
  const mono = SIDEBAR_ISSUERS.find((i) => i.href === `/${c.issuer}`)?.mono ?? c.name.charAt(0);
  const chains = inWords(c.chain_ids.map((id) => CHAIN_NAMES[id] ?? `chain ${id}`));
  const addresses =
    c.addresses.length === 1
      ? `<p>${renderAddress(c, c.addresses[0]!)}</p>`
      : `<details><summary>${c.addresses.length} addresses</summary><ul class="sc-list">${c.addresses.map((a) => `<li>${renderAddress(c, a)}</li>`).join('')}</ul></details>`;
  // A card whose supply adds up shows it in its checks; any other state is said in words.
  const state = c.state === 'green' ? '' : `<p class="sc-state">${renderStatus(PILL_STATUS[c.state], c.line)}</p>`;
  return `<article class="stock-card${c.primary ? ' primary' : ''}" id="${escapeHtml(c.issuer)}">
<div class="sc-head"><span class="${monoClass(c.issuer)}" aria-hidden="true">${escapeHtml(mono)}</span><p><b>${escapeHtml(c.name)}</b> <span class="sc-sym">${escapeHtml(c.symbol)}</span><br><span class="sc-chains">${escapeHtml(chains)}</span></p></div>
${addresses}
${c.pills ? renderPillStrip(c.pills, c.chain_ids[0] ?? 1) : ''}
${state}${c.stamp ? renderProofStamp(c.stamp.block, c.stamp.time, now, 'compared at') : ''}${c.source ? `<p class="sc-source">${escapeHtml(c.source)}</p>` : ''}
</article>`;
}

const DESIGN: readonly QuestionId[] = ['create', 'change', 'freeze', 'multiplier'];

/** The four design answers grouped by their short words, in question order: "One key: create,
 * multiplier. 2 signatures: change." An issuer without an answer for a question is "Not read yet". */
export function versionLine(slices: readonly (Slice | null)[]): string {
  const groups = new Map<string, QuestionId[]>();
  for (const q of DESIGN) {
    const short = slices.find((s) => s?.question === q)?.short ?? 'Not read yet';
    groups.set(short, [...(groups.get(short) ?? []), q]);
  }
  return [...groups].map(([short, qs]) => `${short}: ${qs.join(', ')}.`).join(' ');
}

export function renderStockTop(v: StockView, now: Date): string {
  const copies = v.lookAlikes.length === 0 ? 'No copies catalogued.' : v.lookAlikes.length === 1 ? 'One copy catalogued.' : `${v.lookAlikes.length} copies catalogued.`;
  const head = v.cards.map((c) => `<th scope="col">${escapeHtml(c.name)}</th>`).join('');
  const rows = v.grid.map((r) => `<tr><th scope="row">${escapeHtml(r.label)}</th>${r.cells.map((c) => `<td>${renderSliceShort(c.slice)}</td>`).join('')}</tr>`).join('\n');
  const roses = v.cards
    .map((c, i) => {
      const slices = v.grid.map((r) => r.cells[i]?.slice ?? null);
      return `<figure class="version-rose">${renderRosette(slices.filter((s): s is Slice => s !== null), 60)}<figcaption><b>${escapeHtml(c.name)}</b><span>${escapeHtml(versionLine(slices))}</span></figcaption></figure>`;
    })
    .join('');
  const note = v.coinbaseNote ? `<p class="muted sc-note">${escapeHtml("Coinbase's tokens on Base: shown with the first B20 report.")}</p>` : '';
  // Listed here, not linked to the token page's section: that section holds only Robinhood's own
  // look-alikes, and a stock-only page has none.
  const lookAlikes =
    v.lookAlikes.length > 0
      ? `<details class="sc-lookalikes" id="stock-look-alikes"><summary>Look-alikes: ${v.lookAlikes.length}</summary><ul>${v.lookAlikes
          .map((l) => `<li><a href="/t/${escapeHtml(l.address)}">${escapeHtml(l.name)}</a>, a copy of ${escapeHtml(l.of)}&#39;s token: <code>${escapeHtml(l.address)}</code></li>`)
          .join('')}</ul></details>`
      : '<p class="sc-lookalikes">Look-alikes: none catalogued</p>';
  const marks = v.grid.flatMap((r) => r.cells.flatMap((c) => (c.slice ? [c.slice.mark] : [])));
  return `<section class="stock-top">
<nav class="crumbs" aria-label="Breadcrumb"><a href="/compare">Stocks</a></nav>
<h1>${escapeHtml(v.name || v.ticker)}</h1>
<p class="stock-id"><span class="tk">${escapeHtml(v.ticker)}</span>${v.isin ? ` ISIN ${escapeHtml(v.isin)}` : ''}</p>
<p class="stock-lede">Tokenized by ${plural(v.issuers, 'issuer')} on ${plural(v.chains, 'chain')}. ${copies}</p>
<section id="versions" aria-label="Versions">
<div class="stock-cards">
${v.cards.map((c) => renderCard(c, now)).join('\n')}
</div>
${note}
</section>
<section id="control" aria-labelledby="control-h">
<h2 id="control-h">Who controls each version</h2>
<div class="roses">${roses}</div>
<details class="answers"><summary>The five questions, answer by answer</summary>
<div class="table-scroll"><table class="stock-grid"><thead><tr><th></th>${head}</tr></thead><tbody>
${rows}
</tbody></table></div>
${renderControlLegend(marks)}
<p class="muted sc-read">Read from each issuer&#39;s contracts. <a href="/methodology">How we check</a></p>
</details>
</section>
${lookAlikes}
</section>`;
}
