/**
 * pegproof.com: the findings, a status line per running check, and the methodology. A link to a page that is no
 * longer here answers 301 to the home page, and the API, the MCP server and the data files answer 410, so links
 * and agents learn what is gone instead of guessing.
 */
import { Hono } from 'hono';
import { FINDINGS_MD, METHODOLOGY_MD } from './docs.gen.js';
import type { Env } from './env.js';
import { CONTACT_EMAIL, renderHome, renderMethodology, renderNotFound, SOURCE_URL } from './page.js';
import { cachedStatus } from './status.js';

const ORIGIN = 'https://pegproof.com';

const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'public, max-age=60',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const TEXT = (type: string) => ({ 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'public, max-age=300' });

/** RFC 9116. Renew Expires before it passes (the test fails once it has). */
export const SECURITY_TXT = `Contact: mailto:${CONTACT_EMAIL}
Expires: 2027-11-01T00:00:00.000Z
Preferred-Languages: en
Canonical: ${ORIGIN}/.well-known/security.txt
`;

const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${ORIGIN}/</loc></url>
  <url><loc>${ORIGIN}/methodology</loc></url>
</urlset>
`;

/** Paths of pages that are no longer here: a link to one lands on the findings. */
const OLD_PAGE = /^\/(t|stock|robinhood|coinbase|ondo|xstocks|bstocks|b20|compare|events|changes|reports|status|docs|search|privacy|tokens)(\/|$)/;
/** The API, the MCP server, discovery and data files: gone, and said so. */
const GONE = /^\/(v1|api|mcp)(\/|$)|^\/\.well-known\/|^\/(llms\.txt|openapi\.json|registry\.(json|csv)|tokens\.csv|compare\.csv|changes\.xml)$|\.(csv|sh)$/;

export const GONE_TEXT = `pegproof no longer serves an API, an MCP server or data files. Its findings, with the transactions behind them, are at ${ORIGIN}/ and in FINDINGS.md at ${SOURCE_URL}.\n`;

const app = new Hono<{ Bindings: Env }>();

app.use('*', async (c, next) => {
  if (c.env.PUBLIC_ENABLED !== '1') return c.text('pegproof is offline for now.\n', 503);
  await next();
});

app.get('/', async (c) => c.body(renderHome(await cachedStatus(c.env)), 200, HTML_HEADERS));
app.get('/methodology', (c) => c.body(renderMethodology(), 200, HTML_HEADERS));
app.get('/methodology.md', (c) => c.body(METHODOLOGY_MD, 200, TEXT('text/markdown')));
app.get('/findings.md', (c) => c.body(FINDINGS_MD, 200, TEXT('text/markdown')));
app.get('/sitemap.xml', (c) => c.body(SITEMAP, 200, TEXT('application/xml')));
app.get('/.well-known/security.txt', (c) => c.body(SECURITY_TXT, 200, TEXT('text/plain')));

app.all('*', (c) => {
  const path = c.req.path;
  if (GONE.test(path)) return c.body(GONE_TEXT, 410, TEXT('text/plain'));
  if (OLD_PAGE.test(path)) return c.redirect('/', 301);
  return c.body(renderNotFound(), 404, HTML_HEADERS);
});

export default app;
