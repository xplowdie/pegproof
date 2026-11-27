/**
 * /events: everything pegproof saw, newest first (spec 2026-11-10-site-redesign, A3), each with its
 * stock, its state in words and its transactions on the chain's explorer. Pure.
 */
import type { SiteEvent } from '../events.js';
import { renderEventList } from './control-home.js';
import { renderLayout } from './layout.js';

export function renderEventsPage(events: readonly SiteEvent[]): string {
  const body = `<section class="ctl-hero">
<h1>What happened</h1>
<p class="ctl-lede">What pegproof saw on-chain, newest first: exceptions the checks confirmed, questions still open, and look-alike tokens as they were found. Each links to the stock and to its transactions.</p>
</section>
<section aria-label="Events">
${renderEventList(events, true)}
</section>`;
  return renderLayout('pegproof — what happened', body, {});
}
