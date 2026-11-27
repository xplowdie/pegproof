/**
 * The pill as a page shows it: a <details> whose summary is the label with a glyph and the state in
 * words, and whose detail lists each exception or open question with its transactions on the chain's
 * explorer, what pegproof did and since when, the basis and the as-of. Works without JavaScript, by
 * tap and by keyboard; the colour is never the only carrier of the state.
 */
import { PILL_NAMES, type PillName } from '../pill-types.js';
import { PILL_TITLES, pillLabel, type Pill, type PillAsOf, type PillItem, type PillState } from '../pills.js';
import { escapeHtml, formatAsOf } from './layout.js';
import { PILL_STATUS, renderGlyph } from './status.js';

export { PILL_CSS } from './styles.js';

/** The explorer a transaction links to, per chain. */
export const EXPLORER_TX: Readonly<Record<number, string>> = {
  1: 'https://etherscan.io/tx/',
  56: 'https://bscscan.com/tx/',
  8453: 'https://basescan.org/tx/',
  4663: 'https://robinhoodchain.blockscout.com/tx/',
};

export const PILL_STATE_WORDS: Record<PillState, string> = {
  green: 'adds up',
  red: 'differs',
  open: 'open question',
  grey: 'not checked yet',
};

const TX = /^0x[0-9a-f]{64}$/;

function txLink(tx: string, chainId: number): string {
  const base = EXPLORER_TX[chainId];
  const short = `${tx.slice(0, 10)}…${tx.slice(-6)}`;
  if (!base || !TX.test(tx)) return `<code>${escapeHtml(short)}</code>`;
  return `<a class="mono" href="${escapeHtml(base + tx)}">${escapeHtml(short)}</a>`;
}

function asOfText(a: PillAsOf): string | null {
  if (a === null) return null;
  if (a.kind === 'cursor') return formatAsOf({ block: a.block, time: a.time });
  if (a.kind === 'day') return `list checked on ${a.day}`;
  return `facts read on ${a.day}`;
}

function renderItem(i: PillItem, chainId: number): string {
  const who = i.symbol ? `<b>${escapeHtml(i.symbol)}</b> ` : '';
  const state = i.state === 'open' ? 'Open question' : 'Exception';
  const since = i.since ? ` Open since ${escapeHtml(i.since)}.` : '';
  const txs = i.txs.length > 0 ? ` <span class="ck-txs">${i.txs.map((t) => txLink(t, chainId)).join(' ')}</span>` : '';
  const source = i.source ? ` <a href="${escapeHtml(i.source)}">source</a>` : '';
  const did = i.actions.length > 0 ? `<ul class="ck-did">${i.actions.map((a) => `<li>${escapeHtml(a.date)}: ${escapeHtml(a.what)}</li>`).join('')}</ul>` : '';
  return `<li class="ck-item st-${PILL_STATUS[i.state]}">${who}<span class="ck-word">${state}:</span> ${escapeHtml(i.text)}.${since}${txs}${source}${did}</li>`;
}

/** One pill. `chainId` decides where its transactions link. */
export function renderPill(p: Pill, chainId: number): string {
  const glyph = renderGlyph(PILL_STATUS[p.state]);
  const summary = `<summary>${glyph}${escapeHtml(pillLabel(p))}<span class="sr">: ${PILL_STATE_WORDS[p.state]}</span></summary>`;
  const lines: string[] = [`<p class="ck-state">${escapeHtml(PILL_TITLES[p.name])}: ${PILL_STATE_WORDS[p.state]}.</p>`];
  if (p.note) lines.push(`<p>${escapeHtml(p.note)}</p>`);
  if (p.items.length > 0) lines.push(`<ul class="ck-items">${p.items.map((i) => renderItem(i, chainId)).join('')}</ul>`);
  if (p.basis) lines.push(`<p class="ck-basis">Checked against: ${escapeHtml(p.basis)}.</p>`);
  const asOf = asOfText(p.asOf);
  if (asOf) lines.push(`<p class="ck-asof">${escapeHtml(asOf)}</p>`);
  return `<details class="ck st-${PILL_STATUS[p.state]}">${summary}<div class="ck-detail">${lines.join('')}</div></details>`;
}

/** The five pills in their fixed order. */
export function renderPillStrip(pills: Record<PillName, Pill>, chainId: number): string {
  return `<div class="ck-strip">${PILL_NAMES.map((n) => renderPill(pills[n], chainId)).join('')}</div>`;
}

export const PILL_LEGEND_HTML = `<p class="ck-legend">
<span class="ck-key st-adds">${renderGlyph('adds')} adds up</span>
<span class="ck-key st-differs">${renderGlyph('differs')} differs, with its transactions</span>
<span class="ck-key st-open">${renderGlyph('open')} open question: looked at, not explained yet</span>
<span class="ck-key st-unchecked">${renderGlyph('unchecked')} not checked yet</span>
</p>`;
