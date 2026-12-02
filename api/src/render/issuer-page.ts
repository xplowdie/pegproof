/**
 * One issuer's page: its five pills, the facts read from its contracts and published list (each with
 * its source and the day or block it was read), the reserves line, and its open questions with what
 * pegproof did. Static per deploy apart from the pills.
 */
import type { IssuerFacts } from '../issuer-facts.js';
import { ISSUER_NAMES } from '../lookup.js';
import type { OpenQuestion } from '../open-questions.js';
import type { IssuerId, PillName } from '../pill-types.js';
import type { Pill } from '../pills.js';
import { escapeHtml, renderLayout } from './layout.js';
import { issuerContents } from './issuer-answers.js';
import { PILL_LEGEND_HTML, renderPillStrip } from './pills.js';
import { CHAIN_NAMES } from './token-page.js';
import { fold } from './fold.js';

const n = (v: number) => v.toLocaleString('en-US');
const link = (text: string, href: string) => `${escapeHtml(text)} <a href="${escapeHtml(href)}">source</a>`;

function chainLine(c: IssuerFacts['chains'][number]): string {
  const name = CHAIN_NAMES[c.chain_id] ?? `chain ${c.chain_id}`;
  if (c.listed === null) return `${escapeHtml(name)}: tokens not counted here`;
  const supply = c.with_supply === null ? '' : `, ${n(c.with_supply)} with supply above zero`;
  const at = c.block === null ? '' : `, read at block ${n(c.block)}`;
  return `${escapeHtml(name)}: ${n(c.listed)} tokens on the issuer&#39;s list${supply}${at}`;
}

function renderQuestion(q: OpenQuestion): string {
  const did = q.actions.map((a) => `<li>${escapeHtml(a.date)}: ${escapeHtml(a.what)}</li>`).join('');
  const state = q.state === 'open' ? 'Open question' : q.state === 'red' ? 'Exception' : 'Explained';
  return `<li class="iq iq-${q.state}"><b>${state}: ${escapeHtml(q.title)}</b> <span class="muted">since ${escapeHtml(q.since)}</span><p>${escapeHtml(q.detail)}</p>${did ? `<p class="muted">What pegproof did:</p><ul>${did}</ul>` : ''}</li>`;
}

/** bStocks: no published list, so its contracts were found on chain; how, when, and how many. */
function foundOnChain(facts: IssuerFacts): string {
  const f = facts.found_on_chain;
  if (!f) return '';
  const chain = CHAIN_NAMES[f.chain_id] ?? `chain ${f.chain_id}`;
  return `<p><strong>Contracts found on chain, not on an issuer list:</strong> ${f.tokens.toLocaleString('en-US')} tokens on ${escapeHtml(chain)}, read on ${escapeHtml(f.read_on)} at block ${f.block.toLocaleString('en-US')}. ${escapeHtml(f.method)}</p>`;
}

/** The public kit that rebuilds Coinbase's B20 checks from public data (MIT). */
const B20_VERIFY_REPO = 'https://github.com/xplowdie/b20-verify';

/** The issuer page with the home's blocks (spec 2026-11-27 pages round): `parts` carries the head
 * (the one h1), the control block and the events section (render/issuer-answers.ts). Its tokens come
 * first, then control, the checks, facts and open questions folded, and what happened last. */
export function renderIssuerPage(id: IssuerId, facts: IssuerFacts, pills: Record<PillName, Pill>, questions: readonly OpenQuestion[], chainId: number, parts: { head: string; control: string; events: string; solana?: string }): string {
  const name = ISSUER_NAMES[id];
  const mine = questions.filter((q) => q.issuer === id && q.state !== 'green');
  const rows = [
    ['Chains', facts.chains.map(chainLine).join('<br>')],
    // Once the five answers are there (the block above), they say who can mint and who sets the multiplier.
    ...(facts.answers
      ? []
      : [
          ['Who can mint', link(facts.minting.text, facts.minting.source)],
          ['Daily cap', facts.daily_cap ? link(facts.daily_cap.text, facts.daily_cap.source) : 'None read on-chain.'],
          ['Multiplier', link(facts.multiplier.text, facts.multiplier.source)],
        ]),
    ['Price feeds', facts.price_feeds.length ? facts.price_feeds.map((f) => link(f.name, f.source)).join('<br>') : 'None read.'],
  ]
    .map(([k, v]) => `<tr><th scope="row">${k}</th><td>${v}</td></tr>`)
    .join('\n');
  const tokens = facts.chains.map((c) => `<li>${chainLine(c)}</li>`).join('');
  const body = `${parts.head}
<section id="its-tokens" aria-labelledby="its-tokens-h"><h2 id="its-tokens-h">Its tokens</h2>
<ul class="tok-chains">${tokens}</ul>
<p><a href="/compare">Every stock and which issuers list it</a></p>
</section>
${parts.control}
${parts.solana ?? ''}
${fold('checks', 'Checks', `<section aria-label="Checks">
${renderPillStrip(pills, chainId)}
${PILL_LEGEND_HTML}
${id === 'coinbase' ? `<p>Re-run these checks yourself: <a href="${B20_VERIFY_REPO}">b20-verify</a> rebuilds them from Coinbase's published list and Base's logs and state.</p>` : ''}
</section>`)}
${fold('facts', 'Facts and sources', `<section aria-label="Facts">
<p class="muted">${escapeHtml(facts.control)}. Facts read on ${escapeHtml(facts.read_on)}.</p>
<div class="table-scroll"><table class="facts"><tbody>
${rows}
</tbody></table></div>
<p>${escapeHtml(facts.reserves_line)}</p>
${foundOnChain(facts)}
</section>`)}
${fold('questions', `Open questions (${mine.length})`, `<section aria-label="Open questions">
${mine.length ? `<ul class="iq-list">${mine.map(renderQuestion).join('\n')}</ul>` : '<p class="muted">None.</p>'}
</section>`)}
${parts.events}
<p class="muted">The comparison with the other issuers is on the <a href="/#issuers">home page</a>.</p>`;
  return renderLayout(`pegproof — ${name}`, body, { contents: issuerContents(body), phoneContents: false, current: `/${id}` });
}
