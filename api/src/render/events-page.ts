/**
 * /events: everything pegproof saw, newest first (spec 2026-11-10-site-redesign, A3), each with its
 * stock, its state in words and its transactions on the chain's explorer. Pure.
 */
import type { SiteEvent } from '../events.js';
import { renderEventList } from './control-home.js';
import { escapeHtml, renderLayout } from './layout.js';
import type { IssuerId } from '../pill-types.js';

export function renderEventsPage(events: readonly SiteEvent[], issuer?: { id: IssuerId; name: string; note?: string | null }): string {
  const head = issuer
    ? `<h1>${escapeHtml(`${issuer.name}'s events`)}</h1>
<p class="ctl-lede">What pegproof saw on-chain for ${escapeHtml(issuer.name)}, newest first. <a href="/events">All issuers</a></p>${issuer.note ? `\n<p class="muted">${escapeHtml(issuer.note)}</p>` : ''}`
    : `<h1>What happened</h1>
<p class="ctl-lede">What pegproof saw on-chain, newest first: exceptions the checks confirmed, questions still open, and look-alike tokens as they were found. Each links to the stock and to its transactions.</p>`;
  const body = `<section class="ctl-hero">
${head}
</section>
<section aria-label="Events">
${renderEventList(events, true)}
</section>`;
  return renderLayout(issuer ? `pegproof — ${issuer.name}'s events` : 'pegproof — what happened', body, {});
}

/** /events/{anything else}. */
export function renderEventsNotFound(): string {
  return renderLayout('pegproof — no such issuer', '<h1>No such issuer</h1>\n<p class="muted">pegproof reads Robinhood, Coinbase, Ondo, xStocks and bStocks. <a href="/events">All events</a></p>', {});
}
