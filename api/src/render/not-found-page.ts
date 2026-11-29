/** The site's 404: an address no route answers. The page never echoes the address, so a link cannot put
 * anything on it. */
import { renderLayout } from './layout.js';

/** Paths a program asks for (the JSON routes, the MCP server, files): their 404 stays JSON, as /docs says
 * of every JSON route's errors. */
export function isProgramPath(path: string): boolean {
  if (/^\/(api|v1)\//.test(path) || path === '/mcp' || path.startsWith('/mcp/')) return true;
  return /\.[a-z0-9]+$/i.test(path.slice(path.lastIndexOf('/') + 1));
}

export function renderNotFoundPage(): string {
  const body = `<h1>Page not found</h1>
<p>No page on pegproof has this address. Search for a stock, a ticker or a contract address:</p>
<form class="check" action="/search" method="get" role="search"><label class="sr" for="nf-q">Stock, ticker or address</label><input id="nf-q" name="q" placeholder="Stock, ticker or address" autocomplete="off" spellcheck="false"> <button type="submit">Search</button></form>
<p>Or start from <a href="/">the overview</a>, <a href="/robinhood">Robinhood&#39;s tokens</a> or <a href="/compare">every stock and its issuers</a>.</p>`;
  return renderLayout('pegproof — page not found', body, {});
}
