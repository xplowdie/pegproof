/**
 * /events: everything pegproof saw, grouped by day, newest first (spec 2026-11-27 pages round). Each
 * event is its plain sentence with the issuer's monogram and a chip in words; the technical text and
 * the transactions sit under Details. /events/{issuer} is the same page for one issuer. Pure.
 */
import type { SiteEvent } from '../events.js';
import { renderEventRow } from './control-home.js';
import { escapeHtml, possessive, renderLayout } from './layout.js';
import type { IssuerId } from '../pill-types.js';

/** "6 November 2026" for 2026-11-06. */
function dayWords(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** The events (already newest first) under one heading per day, keeping their order within a day. */
function renderDays(events: readonly SiteEvent[]): string {
  if (!events.length) return '<p class="muted">Nothing seen yet.</p>';
  const days: { day: string; events: SiteEvent[] }[] = [];
  for (const e of events) {
    const last = days[days.length - 1];
    if (last && last.day === e.day) last.events.push(e);
    else days.push({ day: e.day, events: [e] });
  }
  return days
    .map(
      (d) =>
        `<h2 class="small-h" id="day-${escapeHtml(d.day)}"><time datetime="${escapeHtml(d.day)}">${escapeHtml(dayWords(d.day))}</time></h2>\n<ul class="ctl-events ev">${d.events.map(renderEventRow).join('')}</ul>`
    )
    .join('\n');
}

export function renderEventsPage(events: readonly SiteEvent[], issuer?: { id: IssuerId; name: string; note?: string | null }): string {
  const head = issuer
    ? `<h1>${escapeHtml(`${possessive(issuer.name)} events`)}</h1>
<p class="ctl-lede">What pegproof saw on-chain for ${escapeHtml(issuer.name)}, by day, newest first. <a href="/events">All issuers</a></p>${issuer.note ? `\n<p class="muted">${escapeHtml(issuer.note)}</p>` : ''}`
    : `<h1>What happened</h1>
<p class="ctl-lede">What pegproof saw on-chain, by day, newest first: exceptions the checks confirmed, questions still open, look-alike tokens as they were found, and Robinhood&#39;s uses of its powers. The transactions are under Details.</p>`;
  const body = `<section class="ctl-hero">
${head}
</section>
<section aria-label="Events">
${renderDays(events)}
</section>`;
  return renderLayout(issuer ? `pegproof — ${possessive(issuer.name)} events` : 'pegproof — what happened', body, { current: '/events' });
}

/** /events/{anything else}. */
export function renderEventsNotFound(): string {
  return renderLayout('pegproof — no such issuer', '<h1>No such issuer</h1>\n<p class="muted">pegproof reads Robinhood, Coinbase, Ondo, xStocks and bStocks. <a href="/events">All events</a></p>', {});
}
