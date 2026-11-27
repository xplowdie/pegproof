/**
 * Where the search box sends a query (GET /search?q=, a 302 that works without JavaScript; 0 D1):
 * an address to its page; an issuer's name to its page; a US ticker to its stock page; another
 * issuer's token symbol to its stock's page (or its address page when the stock is listed outside
 * the US); a company name that names exactly one stock to that stock; anything else to the
 * suggestions page. Pure, so the order is testable.
 */
import { ADDRESS_PARAM } from './address.js';
import { listedTokens, type ListedToken } from './issuer-lists.js';
import { stockByKey, stockOfToken, stocksByName } from './stocks.js';

const ISSUER_PAGES: Record<string, string> = {
  robinhood: '/robinhood',
  coinbase: '/coinbase',
  ondo: '/ondo',
  'ondo global markets': '/ondo',
  xstocks: '/xstocks',
  'x stocks': '/xstocks',
  bstocks: '/bstocks',
  'b stocks': '/bstocks',
};
/** Longer queries are no ticker, name or address: straight to the suggestions page. */
const MAX_QUERY = 64;

let bySymbol: Map<string, ListedToken> | null = null;
function listedBySymbol(symbol: string): ListedToken | undefined {
  if (!bySymbol) {
    bySymbol = new Map();
    for (const t of listedTokens()) if (!bySymbol.has(t.symbol.toLowerCase())) bySymbol.set(t.symbol.toLowerCase(), t);
  }
  return bySymbol.get(symbol.toLowerCase());
}

export function searchTarget(raw: string): string {
  const q = raw.trim();
  if (q === '') return '/';
  const suggestions = `/t/${encodeURIComponent(q)}`;
  if (q.length > MAX_QUERY) return suggestions;
  if (ADDRESS_PARAM.test(q)) return `/t/${q.toLowerCase()}`;
  const issuer = ISSUER_PAGES[q.toLowerCase()];
  if (issuer) return issuer;
  const stock = stockByKey(q);
  if (stock) return `/t/${stock.key}`;
  const listed = listedBySymbol(q);
  if (listed) {
    const ofListed = stockOfToken(listed.address);
    return ofListed ? `/t/${ofListed.key}` : `/t/${listed.address}`;
  }
  const named = stocksByName(q);
  if (named.length === 1) return `/t/${named[0]!.key}`;
  return suggestions;
}
