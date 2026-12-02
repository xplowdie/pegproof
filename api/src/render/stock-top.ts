/**
 * The top of a stock's page (`/t/{TICKER}`), comparison first (spec 2026-11-27 pages round): the stock
 * tokenized as the one title, then who controls each version (five tiles, the holder line and the
 * answers per token, every address whole), then the copycats. Robinhood's and Coinbase's detail follow
 * on the token page, folded.
 */
import type { StockCard, StockView } from '../stock-view.js';
import { renderControlLegend } from './control.js';
import { renderAnswersFold, renderTileHead, renderTiles } from './control-tiles.js';
import { escapeHtml, SIDEBAR_ISSUERS } from './layout.js';
import { PILL_STATUS, renderProofStamp, renderStatus } from './status.js';
import { monoClass } from './theme.js';
import { renderStockSolana } from './stock-solana.js';
import { CHAIN_NAMES } from './token-page.js';

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
/** "Ethereum", "Ethereum and BNB Chain", "Ethereum, BNB Chain and Robinhood Chain". */
const inWords = (xs: readonly string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

export function stockContents(v: StockView): { id: string; label: string }[] {
  return [
    { id: 'control', label: 'Who controls each version' },
    ...(v.solana ? [{ id: 'on-solana', label: 'On Solana' }] : []),
    { id: 'copycats', label: 'Copycats' },
  ];
}

/** An address, whole (a look-alike can share its first and last characters), linked to its own
 * page: none for Robinhood's (this page is it) or Coinbase's (no address page reads its list). */
function renderAddress(c: StockCard, a: string): string {
  const code = `<code class="sc-addr">${escapeHtml(a)}</code>`;
  return c.primary || c.issuer === 'coinbase' ? code : `<a href="/t/${escapeHtml(a)}">${code}</a>`;
}

function renderVersion(c: StockCard, now: Date): string {
  const mono = SIDEBAR_ISSUERS.find((i) => i.href === `/${c.issuer}`)?.mono ?? c.name.charAt(0);
  const chains = inWords(c.chain_ids.map((id) => CHAIN_NAMES[id] ?? `chain ${id}`));
  const addresses =
    c.addresses.length === 1
      ? `<p>${renderAddress(c, c.addresses[0]!)}</p>`
      : `<details><summary>${c.addresses.length} addresses</summary><ul class="sc-list">${c.addresses.map((a) => `<li>${renderAddress(c, a)}</li>`).join('')}</ul></details>`;
  // A version whose supply adds up shows it in its tile and stamp; any other state is said in words.
  const state = c.state === 'green' ? '' : `<p class="sc-state">${renderStatus(PILL_STATUS[c.state], c.line)}</p>`;
  return `<li class="version${c.primary ? ' primary' : ''}" id="${escapeHtml(c.issuer)}">
<div class="sc-head"><span class="${monoClass(c.issuer)}" aria-hidden="true">${escapeHtml(mono)}</span><p><b>${escapeHtml(c.name)}</b> <span class="sc-sym">${escapeHtml(c.symbol)}</span><br><span class="sc-chains">${escapeHtml(chains)}</span></p></div>
${addresses}
${renderTiles(c.tiles)}
<p class="holder-line">${escapeHtml(c.holders)}</p>
${state}${c.stamp ? renderProofStamp(c.stamp.block, c.stamp.time, now, 'compared at') : ''}${c.source ? `<p class="sc-source">${escapeHtml(c.source)}</p>` : ''}
${renderAnswersFold(c.tiles, c.name)}
</li>`;
}

function copycatSentence(n: number): string {
  if (n === 0) return 'None catalogued.';
  return `${n === 1 ? '1 other contract copies this stock\'s token' : `${n} other contracts copy this stock\'s tokens`}. Compare the whole address before you accept a token.`;
}

export function renderStockTop(v: StockView, now: Date): string {
  const name = v.name || v.ticker;
  const copies = v.lookAlikes.length === 0 ? 'No copycat contract catalogued.' : `${plural(v.lookAlikes.length, 'copycat contract')} catalogued.`;
  const note = v.coinbaseNote ? `<p class="muted sc-note">${escapeHtml("Coinbase's tokens on Base: shown with the first B20 report.")}</p>` : '';
  const list =
    v.lookAlikes.length > 0
      ? `<details class="sc-lookalikes" id="stock-look-alikes"><summary>${v.lookAlikes.length === 1 ? 'The copy: 1' : `The copies: ${v.lookAlikes.length}`}</summary><ul>${v.lookAlikes
          .map((l) => `<li><a href="/t/${escapeHtml(l.address)}">${escapeHtml(l.name)}</a>, a copy of ${escapeHtml(l.of)}&#39;s token: <code>${escapeHtml(l.address)}</code></li>`)
          .join('')}</ul></details>`
      : '';
  const marks = v.cards.flatMap((c) => c.tiles.map((t) => t.mark));
  return `<section class="stock-top">
<nav class="crumbs" aria-label="Breadcrumb"><a href="/compare">Stocks</a></nav>
<h1>${escapeHtml(`${name}, tokenized`)}</h1>
<p class="stock-id"><span class="tk">${escapeHtml(v.ticker)}</span>${v.isin ? ` ISIN ${escapeHtml(v.isin)}` : ''}</p>
<p class="stock-lede">${plural(v.issuers, 'issuer')} turn${v.issuers === 1 ? 's' : ''} ${escapeHtml(name)} shares into tokens, on ${plural(v.chains + (v.solana ? 1 : 0), 'chain')}. ${copies}</p>
<section id="control" aria-labelledby="control-h">
<h2 id="control-h">Who controls each version</h2>
<div class="ct-heads">${renderTileHead()}${renderTileHead()}</div>
<ol class="versions" id="versions">
${v.cards.map((c) => renderVersion(c, now)).join('\n')}
</ol>
${renderControlLegend(marks)}
${note}
</section>
${v.solana ? renderStockSolana(v.solana) : ''}
<section id="copycats" aria-labelledby="copycats-h">
<h2 id="copycats-h">Copycats</h2>
<p>${escapeHtml(copycatSentence(v.lookAlikes.length))}</p>
${list}
</section>
</section>`;
}
