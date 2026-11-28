/**
 * The block every issuer page opens with (spec 2026-11-10-site-redesign, A2): the rosette, the
 * issuer's name and one line, the five questions with their answers and sources, who has power, and
 * what happened. Pure.
 */
import type { ControlRow } from '../comparison.js';
import type { Holder } from '../control.js';
import { QUESTIONS } from '../control.js';
import type { SiteEvent } from '../events.js';
import type { IssuerFacts } from '../issuer-facts.js';
import { renderRosette, renderSliceCell, renderSourceLine, renderUses, type Slice } from './control.js';
import { NO_LIST, renderEventList, renderPlainItem } from './control-home.js';
import { renderLargeTiles, TILE_LABELS, type Tile } from './control-tiles.js';
import { renderHolderCards } from './holder-cards.js';
import { cardGroups, holderGroups } from '../holders.js';
import type { IssuerId } from '../pill-types.js';
import type { Mark } from '../control.js';
import { escapeHtml, possessive } from './layout.js';
import { EXPLORER_TX } from './pills.js';
import { CHAIN_NAMES } from './token-page.js';

const addressUrl = (chainId: number, address: string): string | null => {
  const tx = EXPLORER_TX[chainId];
  return tx ? `${tx.replace(/\/tx\/$/, '/address/')}${address}` : null;
};

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const REPLACED_BY: Record<Holder['kind'], string> = { eoa: 'one key', multisig: 'a multisig', timelock: 'a timelock', unknown: 'a contract not read yet' };

function kindWords(h: Holder): string {
  if (h.upgrader) return `contract, code replaceable by ${REPLACED_BY[h.upgrader.kind]}`;
  if (h.kind === 'eoa') return 'one key';
  if (h.kind === 'multisig') return h.threshold !== null ? `multisig, ${h.threshold} signatures needed` : 'multisig';
  if (h.kind === 'timelock') return h.delay_s !== null ? `timelock, ${Math.round(h.delay_s / 3600)} h delay` : 'timelock';
  return 'not read yet';
}

function holdersOf(facts: IssuerFacts): Holder[] {
  if (!facts.answers) return [];
  const all = Object.values(facts.answers).flatMap((a) => [...a.holders, ...(a.limit?.changers ?? [])]);
  const seen = new Set<string>();
  return all.filter((h) => {
    const k = `${h.chain_id}:${h.address.toLowerCase()}:${h.role}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function renderPower(facts: IssuerFacts): string {
  const holders = holdersOf(facts);
  if (!holders.length) return '<p class="muted">Not read yet.</p>';
  const rows = holders
    .map((h) => {
      const url = addressUrl(h.chain_id, h.address);
      const addr = url ? `<a href="${escapeHtml(url)}">${escapeHtml(short(h.address))}</a>` : escapeHtml(short(h.address));
      return `<tr><td>${escapeHtml(h.role)}</td><td class="mono">${addr}</td><td>${escapeHtml(CHAIN_NAMES[h.chain_id] ?? `chain ${h.chain_id}`)}</td><td>${escapeHtml(kindWords(h))}</td></tr>`;
    })
    .join('');
  return `<div class="table-scroll"><table class="ctl-power"><thead><tr><th>Role</th><th>Address</th><th>Chain</th><th>Who it is</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** `events`: this issuer's; the section is left out when there are none. */
export function renderIssuerAnswers(row: ControlRow, facts: IssuerFacts, events: readonly SiteEvent[], line: string): string {
  const answers = row.slices
    ? row.slices
        .map((s) => {
          const q = QUESTIONS.find((x) => x.id === s.question)!;
          return `<div class="ctl-q"><h3>${escapeHtml(q.text)}</h3>${renderSliceCell(s)}</div>`;
        })
        .join('')
    : `<div class="ctl-q">${renderSliceCell({ question: 'create', mark: 'grey', text: NO_LIST, summary: NO_LIST, short: 'No list published', sources: [] })}</div>`;
  const happened = events.length ? `<h2 id="happened-h">What happened</h2>${renderEventList(events, true)}` : '';
  return `<section class="ctl-issuer">
<div class="ctl-ihead">${renderRosette(row.slices ?? [], 60)}<div><h1>${escapeHtml(row.name)}</h1><p class="muted">${escapeHtml(line)}</p></div></div>
<div class="ctl-qs" id="record">${answers}</div>
<h2 id="power-h">Who has power</h2>
${renderPower(facts)}
${happened}
</section>`;
}

// The issuer pages with the home's blocks (spec 2026-11-27 pages round, plan 2).

/** The rosette, the issuer's name as the one title, and one line. */
export function renderIssuerHead(row: ControlRow, line: string): string {
  return `<div class="ctl-ihead">${renderRosette(row.slices ?? [], 60)}<div><h1>${escapeHtml(row.name)}</h1><p class="muted">${escapeHtml(line)}</p></div></div>`;
}

const tileOf = (s: Slice): Tile => ({ question: s.question, mark: s.mark, summary: s.summary, short: s.short });

/** One answer: its sentence, then its long text, record of use and sources behind "How we know". */
function renderAnswerRow(s: Slice, now: Date, note?: string): string {
  const sources = s.sources.length ? `<p class="ans-src">${s.sources.map(renderSourceLine).join('; ')}</p>` : '';
  const how =
    s.mark === 'grey' && /^not /i.test(s.text) && !s.uses?.length && !sources
      ? ''
      : `<details class="how"><summary>How we know</summary><div class="ans-body"><p>${escapeHtml(s.text)}</p>${renderUses(s.uses, false, now)}${sources}</div></details>`;
  const extra = note ? `<p class="muted">${escapeHtml(note)}</p>` : '';
  return `<div class="ans-row"><p><b>${escapeHtml(TILE_LABELS[s.question])}:</b> ${escapeHtml(s.summary)}</p>${extra}${how}</div>`;
}

/** `notes`: a sentence shown under a question's answer (on /coinbase, how much can be minted now). */
export function renderIssuerControl(row: ControlRow, facts: IssuerFacts, now: Date = new Date(), notes: Partial<Record<Slice['question'], string>> = {}): string {
  const slices = row.slices;
  const answers = slices ? slices.map((s) => renderAnswerRow(s, now, notes[s.question])).join('\n') : `<p>${escapeHtml(NO_LIST)}</p>`;
  const marks: Partial<Record<'create' | 'change' | 'freeze' | 'multiplier', Mark>> = {};
  for (const s of slices ?? []) if (s.question !== 'supply') marks[s.question] = s.mark;
  return `<section id="control" aria-labelledby="control-h">
<h2 id="control-h">${escapeHtml(`Who controls ${possessive(row.name)} tokens`)}</h2>
${renderLargeTiles((slices ?? []).map(tileOf))}
<div class="ctl-qs" id="record">
${answers}
</div>
<h3 id="power-h">Who holds the keys</h3>
${renderHolderCards(cardGroups(holderGroups(facts)), marks)}
</section>`;
}

/** The issuer's latest five events in plain words, and the link to all of them. `null`: the page reads
 * no events (its route stays within its D1 budget), so it only links them and claims nothing. */
export function renderIssuerEvents(issuer: IssuerId, name: string, events: readonly SiteEvent[] | null): string {
  const items = (events ?? []).slice(0, 5).map(renderPlainItem).join('');
  const list = events === null ? '' : items ? `<ul class="ctl-events week">${items}</ul>` : '<p class="muted">Nothing seen yet.</p>';
  return `<section id="happened" aria-labelledby="happened-h">
<h2 id="happened-h">What happened</h2>
${list}
<p><a href="/events/${escapeHtml(issuer)}">${escapeHtml(`All of ${possessive(name)} events`)}</a></p>
</section>`;
}
