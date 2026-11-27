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
import { renderRosette, renderSliceCell } from './control.js';
import { NO_LIST, renderEventList } from './control-home.js';
import { escapeHtml } from './layout.js';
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
