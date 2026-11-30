/**
 * "Who holds the keys" (spec 2026-11-27 pages round, control visual "C"), on the issuer pages: one card
 * per holder of several powers, then holders of one power merged; each card's powers as chips in the
 * tiles' colours, each key short and linked to its chain's explorer (keys, not tokens: the whole-address
 * rule is the stock page's). A proxy holder says who can replace its code.
 */
import type { Mark } from '../control.js';
import type { DesignQuestion } from '../issuer-facts.js';
import { REPLACED_BY, type HolderCard, type HolderGroup } from '../holders.js';
import { TILE_LABELS, tileToken } from './control-tiles.js';
import { escapeHtml } from './layout.js';
import { EXPLORER_TX } from './pills.js';
import { CHAIN_NAMES } from './token-page.js';


const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** "Ethereum", "Ethereum and BNB Chain". */
const inWords = (xs: readonly string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** `titled`: the card's title already says who can replace this holder's code. */
function holderLine(g: HolderGroup, titled = false): string {
  const tx = EXPLORER_TX[g.chain_ids[0] ?? 0];
  const addr = tx ? `<a href="${escapeHtml(`${tx.replace(/\/tx\/$/, '/address/')}${g.address}`)}">${escapeHtml(short(g.address))}</a>` : escapeHtml(short(g.address));
  const chains = inWords(g.chain_ids.map((id) => CHAIN_NAMES[id] ?? `chain ${id}`));
  const upgrade = g.upgrader && !titled ? `, contract, code replaceable by ${REPLACED_BY[g.upgrader.kind]}` : '';
  return `<li>${addr} <span class="muted">${escapeHtml(`${chains}, ${g.roles.join(', ')}${upgrade}`)}</span></li>`;
}

export function renderHolderCards(cards: readonly HolderCard[], marks: Partial<Record<DesignQuestion, Mark>>): string {
  if (cards.length === 0) return '<p class="muted">Holders not read yet.</p>';
  const items = cards.map((c) => {
    const chips = c.questions.map((q) => `<span class="hchip ct-${tileToken(marks[q] ?? 'grey')}">${escapeHtml(TILE_LABELS[q])}</span>`).join('');
    // Only a contract of unread type has a title that names who replaces its code (cardSubject).
    const list = c.holders.map((h) => holderLine(h, c.holders.length === 1 && h.kind === 'unknown')).join('');
    const addresses = c.holders.length > 1 ? `<details><summary>${c.holders.length} addresses</summary><ul class="hcard-addrs">${list}</ul></details>` : `<ul class="hcard-addrs">${list}</ul>`;
    return `<li class="hcard${c.questions.length > 1 ? ' hcard-multi' : ''}">
<p class="hcard-t">${escapeHtml(c.title)}</p>
<p class="hchips">${chips}</p>
${addresses}
</li>`;
  });
  return `<ul class="holder-cards">\n${items.join('\n')}\n</ul>`;
}
