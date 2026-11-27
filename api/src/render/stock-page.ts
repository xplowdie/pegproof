/**
 * The page of a stock Robinhood does not list (`/t/{TICKER}`, the stock block and its look-alikes),
 * the look-alikes catalogued for a stock, and the page for a ticker no issuer lists.
 */
import { ISSUER_NAMES } from '../lookup.js';
import { IMPOSTORS, OTHER_ISSUER_LOOK_ALIKES, REGISTRY_AS_OF } from '../registry.gen.js';
import { ISSUER_LISTS_AS_OF } from '../issuer-lists.gen.js';
import type { Stock, StockToken } from '../stocks.js';
import type { StockView } from '../stock-view.js';
import { renderStockTop, stockContents } from './stock-top.js';
import { escapeHtml, renderLayout } from './layout.js';
import { CHAIN_NAMES } from './token-page.js';

/** The catalogued look-alikes of a stock's tokens, from the registry's and the other issuers' catalogues. */
export function lookAlikesOf(stock: Stock): { address: string; name: string; of: string }[] {
  const addresses = new Set(stock.tokens.flatMap((t) => (t.address ? [t.address] : [])));
  const robinhood = IMPOSTORS.filter((i) => i.classification === 'impostor' && i.mimics && addresses.has(i.mimics.toLowerCase())).map((i) => ({
    address: i.address.toLowerCase(),
    name: i.name,
    of: 'Robinhood',
  }));
  const others = OTHER_ISSUER_LOOK_ALIKES.filter((l) => addresses.has(l.imitates.toLowerCase())).map((l) => ({ address: l.address.toLowerCase(), name: l.name, of: l.issuer_name }));
  return [...robinhood, ...others];
}

/** The page of a stock Robinhood does not list (`/t/{TICKER}`): the top block, the look-alikes, the
 * sources. No D1 beyond the comparison the caller read. */
export function renderStockOnlyPage(v: StockView, now: Date): string {
  const sources = v.cards.map((c) => (c.source === null ? `Robinhood's tokens from pegproof's registry (as of ${REGISTRY_AS_OF})` : c.source));
  const body = `${renderStockTop(v, now)}
<p class="muted">Sources: ${escapeHtml(sources.join('; '))}. pegproof sees issuance on-chain, not shares held by a custodian.</p>`;
  return renderLayout(`pegproof — ${v.ticker} across issuers`, body, { contents: stockContents(v), current: '/compare' });
}

export function renderStockNotFound(param: string): string {
  const body = `<h1>No such stock</h1>
<p class="muted">pegproof reads no tokenized version of &#34;${escapeHtml(param)}&#34;. Search by stock, ticker, token symbol or contract address above.</p>`;
  return renderLayout('pegproof — no such stock', body, {});
}
