import { Hono, type Context } from 'hono';
import { etagMiddleware, notModified } from './etag.js';
import { isPaidRequest, paidCors, paidMethodGuard, x402Gate, x402LogEvent } from './x402-gate.js';
import { paymentsOn } from './payments.js';
import type { Env } from './env.js';
import { renderDocsPage } from './docs.js';
import { PAGE_CSS, PAGE_CSS_HREF } from './render/styles.js';
import { renderMethodologyPage } from './render/methodology-page.js';
import { renderPrivacyPage } from './render/privacy-page.js';
import { renderMcpGuidePage } from './render/mcp-guide-page.js';
import { renderB20Page } from './render/b20-page.js';
import { allowanceAcross } from './render/allowance-now.js';
import { overBudget } from './guardian.js';
import { isCanonicalAddress, isCanonicalTokenParam, paidRoutesApp, paidSurfaceGuard } from './paid-routes.js';
import { CHANGES, changesRss, renderChangesPage } from './changes.js';
import {
  readHealth,
  readEventsPage,
  readHomeExtras,
  readReport,
  readReportList,
  readSiteControl,
  readSiteHistory,
  readSiteSnapshot,
  readStatus,
  readTokenPageSummary,
  readTokenSeries,
  readTokenSummary,
} from './reads.js';
import { impostorsOf, resolveOtherIssuer, resolveToken } from './resolve.js';
import { seriesApp, seriesLimit } from './series.js';
import { addressApp, CANONICAL_ORIGIN } from './address.js';
import { lookupAddress, lookupApp } from './lookup.js';
import { errorJson } from './envelope.js';
import { readSolSummary, solanaEnabled } from './sol-read.js';
import { listedSolanaMints } from './issuer-lists.js';
import { solanaMintRoute, solanaSummaryRoute } from './solana-routes.js';
import { renderSolanaSection } from './render/solana-section.js';
import { searchTarget } from './search.js';
import { findStock, stockIndex, stockOfToken, type Stock } from './stocks.js';
import { stockView } from './stock-view.js';
import { renderStockTop, stockContents } from './render/stock-top.js';
import { SOLANA_ADDRESS } from '../../solana/src/core/types.js';
import { solanaForStock, solanaMintsOfStock, stockOfSolanaMint } from './solana-stocks.js';
import { stockJson } from './stock-json.js';
import { renderCoinbaseDetail, renderStockNotFound, renderStockOnlyPage } from './render/stock-page.js';
import { controlRow, controlRows, issuerRows, pillSupply, pillsForToken, readComparison, withCoinbase, withCoinbaseIndex, type ControlRow, type Supply } from './comparison.js';
import type { Mark } from './control.js';
import type { IssuerFacts } from './issuer-facts.js';
import { ISSUER_NAMES } from './lookup.js';
import { ISSUER_IDS, type IssuerId, type PillName } from './pill-types.js';
import type { Pill } from './pills.js';
import { renderBlockedPage, renderIssuerAnswers, renderIssuerControl, renderIssuerEvents, renderIssuerHead } from './render/issuer-answers.js';
import { CHAIN_NAMES as ISSUER_CHAIN_NAMES } from './render/token-page.js';
import { REGISTRY as RH_REGISTRY } from './registry.gen.js';
import { coinbaseEvents, eventsOf } from './events.js';
import { renderControlHome } from './render/control-home.js';
import { exampleStocks, mostIssuers } from './top-stocks.js';
import { homeFigures } from './home-figures.js';
import { renderEventsNotFound, renderEventsPage } from './render/events-page.js';
import { renderComparePage } from './render/compare-page.js';
import { listsCsv, listsTable } from './stock-lists.js';
import { renderPillStrip } from './render/pills.js';
import { renderIssuerPage } from './render/issuer-page.js';
import { catalogueLookAlikes, thisWeek } from './this-week.js';
import { issuersJson } from './issuers-json.js';
import { b20Enabled, readB20, type B20View } from './b20-read.js';
import { multiplierEnabled } from './mult-read.js';
import { coinbasePills, coinbaseStockKey, placeholderPills } from './pills/coinbase.js';
import { CORPORATE_ACTIONS, ISSUER_FACTS, OPEN_QUESTIONS } from './curated.gen.js';

/** A ticker as typed in a URL: letters, digits, dots and dashes, at most 16. */
const STOCK_PARAM = /^[A-Za-z0-9.\-]{1,16}$/;
import { discoveryApp } from './discovery.js';
import { mcpApp, mcpCors } from './mcp/app.js';
import { csvResponse, seriesCsv, tokensCsv } from './render/csv.js';
import { renderIndexPage, renderTokensPage } from './render/index-page.js';
import { isProgramPath, renderNotFoundPage } from './render/not-found-page.js';
import { renderStatusPage } from './render/status-page.js';
import { isReportKey, notPublishedReason, renderReportNotPublished, renderReportPage, renderReportsList } from './render/reports-page.js';
import { escapeHtml, renderLayout } from './render/layout.js';
import {
  renderAmbiguousTicker,
  renderImpostorPage,
  renderIssuerListedPage,
  renderIssuerLookAlikePage,
  renderListedElsewherePage,
  renderTokenPage,
  renderUnknownToken,
} from './render/token-page.js';
import { verifyScript } from './render/verify-script.js';
import { feedForToken } from '../../collector/src/price-feeds.js';

/** Events shown on a token page. */
const RECENT_EVENTS = 50;

/** The issuers whose published lists hold Solana mints (the home's card links), while the Solana reading is public. */
let SOL_ISSUERS: ReadonlySet<string> | undefined;
function solanaIssuers(env: Env): ReadonlySet<string> | undefined {
  if (!solanaEnabled(env)) return undefined;
  return (SOL_ISSUERS ??= new Set(listedSolanaMints().map((m) => m.issuer)));
}

/** The stock a param names (findStock): the static index first, with no read; else, while B20 is on, the
 * index with Coinbase's tokens and the stocks only it lists, after one read of the B20 summary, returned
 * so the page does not read it again. */
async function lookupStock(env: Env, param: string, names: boolean): Promise<{ stock: Stock; byName: boolean; b20?: B20View | null } | undefined> {
  const local = findStock(param, stockIndex(), names);
  if (local || !b20Enabled(env)) return local;
  const b20 = await readB20(env);
  const found = findStock(param, withCoinbaseIndex(stockIndex(), b20), names);
  return found && { ...found, b20 };
}

/** The stock key of a Coinbase token on Base, by its address in the B20 summary (one read while B20 is on). */
async function coinbaseTokenKey(env: Env, address: string): Promise<string | undefined> {
  if (!b20Enabled(env)) return undefined;
  const t = (await readB20(env))?.summary?.tokens.find((x) => x.address.toLowerCase() === address.toLowerCase());
  return t ? coinbaseStockKey(t.symbol) : undefined;
}

/** An issuer's row of the five questions for its own page, without the market data the home shows. */
function issuerRow(id: IssuerId, facts: IssuerFacts, pills: Record<PillName, Pill>, supply: Supply, record?: Parameters<typeof controlRow>[4]): ControlRow {
  return { name: ISSUER_NAMES[id], where: '', page: `/${id}`, value: null, ...controlRow(id, facts, pills, supply, record) };
}

/** A 200 page saying `what` has no summary row yet (a new deploy or a new token). */
function notMaterialized(c: Context, title: string, what: string) {
  return c.html(renderLayout(title, `<p class="muted">${what} is not processed yet.</p>`, {}), 200, { 'Cache-Control': 'public, max-age=60' });
}

/** Suggestions for a param that is not canonical (a search with a space, a stray newline): the
 * param with its whitespace removed, resolved against the registry only (no D1). A match is
 * offered as a link, never served in place of the 404. */
function suggestionsForNonCanonical(param: string): string[] {
  const r = resolveToken(param.replace(/[\s\u2028\u2029]/g, ''));
  if (r.kind === 'token') return [r.entry.ticker];
  return r.kind === 'unknown' ? r.suggestions : [];
}

/** The app, built once per isolate (below). Nothing in it holds per-request state: bindings
 * reach every handler and middleware through `c.env`, and the payment gate keeps its own
 * per-isolate state (x402-gate.ts). */
function buildApp() {
  const app = new Hono<{ Bindings: Env }>();

  // Open CORS on every response on the paid surface, errors included (x402-gate.ts): registered
  // first, so it also wraps the kill switch below.
  app.use('*', paidCors());
  // The same for /mcp (mcp/app.ts): also first, so the kill switch, the guardian and the limiter
  // answer it with CORS too.
  app.use('*', mcpCors());

  // Kill switch: anything but PUBLIC_ENABLED="1" (unset included) answers 503 on every route, paid included.
  app.use('*', async (c, next) => {
    if (c.env.PUBLIC_ENABLED !== '1') {
      return c.json({ error: 'Public surface temporarily disabled.' }, 503, { 'Retry-After': '600' });
    }
    await next();
  });

  // Paid-surface path guard, ahead of everything else under /api/v1/ (paid-routes.ts): a path the
  // x402 gate's matcher and Hono might read differently never reaches a paid handler.
  app.use('*', paidSurfaceGuard());

  // Only GET is paid (x402-gate.ts): a CORS preflight on a paid path is a 204, any other method a
  // 405, both before the cache, the guardian and the payment gate.
  app.use('*', paidMethodGuard());

  /** Cache key: the URL without its query string, except /v1/series/* which keys on the clamped
   * limit (its body depends on it). */
  function cacheKeyFor(req: Request): string {
    const url = new URL(req.url);
    url.search = url.pathname.startsWith('/v1/series/') ? `?limit=${seriesLimit(url)}` : '';
    return url.toString();
  }

  // Cache API for free GETs, ahead of the guardian (a hit costs no D1, so it is served even when over
  // budget) and ahead of ETag/CORS (so cached entries carry those headers). Only 200s are stored.
  // /api/v1/* is excluded: a hit returns without next(), which would skip the payment gate and serve
  // a paid body for free. The MCP registry's domain proof is excluded too: a rotated key must show at
  // once (2026-11-27, the registry read the old key from this cache and refused the login).
  app.use('*', async (c, next) => {
    if (c.req.method !== 'GET' || c.req.path.startsWith('/api/v1/') || c.req.path === '/.well-known/mcp-registry-auth') {
      await next();
      return;
    }
    const cache = caches.default;
    const key = cacheKeyFor(c.req.raw);
    const cached = await cache.match(key);
    if (cached) {
      const cachedEtag = cached.headers.get('ETag');
      if (cachedEtag && c.req.header('If-None-Match') === cachedEtag) {
        c.res = notModified(cachedEtag);
        return;
      }
      c.res = cached;
      return;
    }
    await next();
    if (c.res.status === 200) {
      await cache.put(key, c.res.clone());
    }
  });

  // Rows-read guardian (guardian.ts): over budget, a cache miss gets 503 before touching D1. Paid routes included.
  app.use('*', async (c, next) => {
    if (overBudget()) {
      return c.json({ error: 'Rows-read budget exceeded for this isolate; try again shortly.' }, 503, { 'Retry-After': '60' });
    }
    await next();
  });

  // Per-IP limiter, after the cache so a hit is never refused. Two key spaces in the same binding
  // (one budget per key): free routes count under the client IP; an /api/v1/ request that carries a
  // PAYMENT-SIGNATURE counts under `pay:` + IP. The gate sends such a request to the facilitator's
  // authenticated /verify before any money moves, so a flood of them must not reach it; but free
  // browsing must never spend a payer's budget, nor paying a browser's (/docs states the limit). An
  // unpaid /api/v1/ request is not limited (once the gate is warm its 402 costs no facilitator
  // call). With payments off (payments.ts, the deployed state) /api/v1/ is free and counts under the
  // IP like every other route. Optional binding: absent means no limit, not fail-closed.
  // /mcp has its own, larger budget (MCP_LIMITER): calls from claude.ai arrive from a few Anthropic
  // addresses, so the site's per-IP budget would be one budget for every Claude user. Without that
  // binding /mcp falls back to PUBLIC_LIMITER.
  app.use('*', async (c, next) => {
    const limiter = (c.req.path === '/mcp' ? c.env.MCP_LIMITER : undefined) ?? c.env.PUBLIC_LIMITER;
    const paidSurface = paymentsOn(c.env) && c.req.path.startsWith('/api/v1/');
    const paying = paidSurface && c.req.header('PAYMENT-SIGNATURE') !== undefined;
    if (limiter && (!paidSurface || paying)) {
      const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
      const { success } = await limiter.limit({ key: paying ? `pay:${ip}` : ip });
      if (!success) {
        return c.json({ error: 'Too many requests from this client; try again shortly.' }, 429, { 'Retry-After': '60' });
      }
    }
    await next();
  });

  // ETag and open CORS on every 200 GET, set after the route ran. Registered before the payment
  // gate, so it wraps it: paid routes get the headers but never a 304 (see etag.ts).
  app.use('*', etagMiddleware());

  // One log line per paid-route request (matched as the gate matches it), registered before the
  // gate so it sees the gate's outcome. The gate's own verdict first (x402LogEvent: a settlement
  // that threw is x402_settle_failed although it is a 502). Else a 402 is x402_settle_failed when it
  // carries a PAYMENT-RESPONSE (a verified payment failed to settle), x402_payment_rejected when the
  // request carried a PAYMENT-SIGNATURE (refused before settlement), else x402_challenge; a 2xx is
  // x402_paid; anything else (a facilitator outage's 502 included) x402_error. `cf` is absent
  // outside Cloudflare (tests, local dev).
  // With payments off every such request is logged `api_free`: the usage measure (2026-11-27).
  app.use('*', async (c, next) => {
    if (!isPaidRequest(c)) return next();
    const paying = c.req.header('PAYMENT-SIGNATURE') !== undefined;
    await next();
    const status = c.res.status;
    const evt = !paymentsOn(c.env)
      ? 'api_free'
      : x402LogEvent(c) ??
      (status === 402
        ? c.res.headers.has('PAYMENT-RESPONSE')
          ? 'x402_settle_failed'
          : paying
            ? 'x402_payment_rejected'
            : 'x402_challenge'
        : status >= 200 && status < 300
          ? 'x402_paid'
          : 'x402_error');
    const cf = (c.req.raw as any).cf;
    console.log(
      JSON.stringify({
        evt,
        status,
        path: c.req.path,
        ua: c.req.header('user-agent') ?? null,
        country: cf?.country ?? null,
        colo: cf?.colo ?? null,
      })
    );
  });

  // The x402 v2 payment gate (x402-gate.ts): USDC on Base or Arbitrum One, prices in x402-prices.ts.
  // Only while PAYMENTS is "1" (payments.ts); off, /api/v1/* answers for free.
  const gate = x402Gate();
  app.use('*', (c, next) => (paymentsOn(c.env) ? gate(c, next) : next()));

  app.route('/', paidRoutesApp);

  // Free series routes, outside /api/v1/ so the payment gate never matches them.
  app.route('/', seriesApp);

  // Free address lookup (registry only, 0 D1), outside /api/v1/ for the same reason.
  app.route('/', addressApp);

  // GET /v1/lookup/{address}: every issuer list that includes an address (0 D1).
  app.route('/', lookupApp);

  // Discovery for agents and indexers: /.well-known/x402, /llms.txt, /methodology.md (static, 0 D1).
  app.route('/', discoveryApp);

  // The MCP server (mcp/app.ts): its tools over JSON-RPC, outside /api/v1/; free while payments are off.
  app.route('/', mcpApp);

  /** GET /health: collection state (reads.ts readHealth). Budget: 1 statement, ≤50 rows. */
  app.get('/health', async (c) => {
    const h = await readHealth(c.env.DB);
    return c.json(h, 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /css/page-{hash}.css: the site's one style sheet (styles.ts), linked from every page's head.
   * The current name is cached for a year: any edit to the sheet changes it. Any other name (a page
   * cached before a deploy) is a 302 to the current one, never stored, so no page is unstyled and no
   * cache holds a sheet under a name that is not its own. */
  app.get('/css/:file{page-[0-9a-z]+\\.css}', (c) => {
    if (c.req.path !== PAGE_CSS_HREF) {
      c.header('Cache-Control', 'no-store');
      return c.redirect(PAGE_CSS_HREF, 302);
    }
    return c.body(PAGE_CSS, 200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=31536000, immutable' });
  });

  /** GET /docs: the static API contract page. */
  app.get('/docs', (c) => c.html(renderDocsPage(solanaEnabled(c.env)), 200, { 'Cache-Control': 'public, max-age=3600' }));

  /** GET /docs/mcp: adding the MCP server to an assistant (the guide a connector directory links to). */
  app.get('/docs/mcp', (c) => c.html(renderMcpGuidePage(solanaEnabled(c.env)), 200, { 'Cache-Control': 'public, max-age=3600' }));

  /** GET /methodology — METHODOLOGY.md as a page. Static content, no D1 read. */
  app.get('/changes', (c) => c.html(renderChangesPage(), 200, { 'Cache-Control': 'public, max-age=3600' }));
  app.get('/changes.xml', (c) =>
    c.body(changesRss(), 200, { 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' })
  );
  app.get('/methodology', (c) => c.html(renderMethodologyPage(), 200, { 'Cache-Control': 'public, max-age=3600' }));
  app.get('/privacy', (c) => c.html(renderPrivacyPage(), 200, { 'Cache-Control': 'public, max-age=3600' }));
  /** /b20 moved to /coinbase with the comparison; old links keep working. */
  app.get('/b20', (c) => {
    c.header('Cache-Control', 'public, max-age=3600');
    return c.redirect('/coinbase', 301);
  });

  /** GET /coinbase — with B20_PUBLIC off: the B20 page's text and grey pills, no figures, 0 D1.
   * With it on: Coinbase's issuer page with its pills (1 statement on the B20 database). */
  app.get('/coinbase', async (c) => {
    const view = await readB20(c.env);
    const facts = ISSUER_FACTS.find((f) => f.issuer === 'coinbase')!;
    if (!view) {
      const grey = placeholderPills('coinbase', null);
      const intro = renderIssuerAnswers(issuerRow('coinbase', facts, grey, { mark: 'grey', text: 'with the first B20 report', short: 'With the first B20 report' }), facts, [], 'Base, results with the first B20 report');
      return c.html(renderB20Page(grey, intro), 200, { 'Cache-Control': 'public, max-age=3600' });
    }
    const pills = coinbasePills(view, CORPORATE_ACTIONS, multiplierEnabled(c.env), new Date()).issuer;
    const row = issuerRow('coinbase', facts, pills, pillSupply(pills.supply), { control: null, now: new Date(), b20: view });
    // This route reads only B20's summary: its events are the pills' items and the record of use in it.
    // Under "Who mints": how much can be minted now, across the listed tokens (render/allowance-now.ts).
    const across = view.summary ? allowanceAcross(view.summary.tokens) : null;
    const parts = { head: renderIssuerHead(row, 'Base, checked every 10 minutes'), control: renderIssuerControl(row, facts, new Date(), across ? { create: across } : {}), events: renderIssuerEvents('coinbase', row.name, view.summary ? coinbaseEvents(pills, view.summary.uses) : null) };
    // "Its tokens": Base's count comes from the B20 list read, not from the facts written before it.
    const listed = view.summary?.tokens.length ?? null;
    const shown = listed === null ? facts : { ...facts, chains: facts.chains.map((ch) => (ch.chain_id === 8453 && ch.listed === null ? { ...ch, listed, block: view.lastBlock } : ch)) };
    return c.html(renderIssuerPage('coinbase', shown, pills, OPEN_QUESTIONS, 8453, parts), 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /ondo, /xstocks, /bstocks — the issuer's facts, dated and sourced, and its grey pills. 0 D1;
   * with SOLANA_PUBLIC on, /ondo and /xstocks read their Solana summary (1 statement on SOL_DB). */
  for (const id of ['ondo', 'xstocks', 'bstocks'] as const) {
    app.get(`/${id}`, async (c) => {
      const facts = ISSUER_FACTS.find((f) => f.issuer === id)!;
      const chainId = facts.chains[0]?.chain_id ?? 1;
      const pills = placeholderPills(id, facts.read_on);
      const chains = facts.chains.map((x) => ISSUER_CHAIN_NAMES[x.chain_id] ?? `chain ${x.chain_id}`).join(' and ');
      const row = issuerRow(id, facts, pills, { mark: 'grey', text: 'not checked yet', short: 'Not checked yet' });
      // 0 D1: the events section links the issuer's events page instead of reading them.
      const sol = id === 'bstocks' ? null : await readSolSummary(c.env, id);
      const parts = { head: renderIssuerHead(row, `${chains}, facts read on ${facts.read_on}`), control: renderIssuerControl(row, facts), events: renderIssuerEvents(id, row.name, null), solana: sol ? renderSolanaSection(sol) : '' };
      return c.html(renderIssuerPage(id, facts, pills, OPEN_QUESTIONS, chainId, parts), 200, { 'Cache-Control': sol ? 'public, max-age=60' : 'public, max-age=3600' });
    });
  }

  /** GET /v1/solana — xStocks' and Ondo's Solana summaries (who holds each power, uses, changes). 1
   * statement on SOL_DB; 503 while SOLANA_PUBLIC is off. */
  app.get('/v1/solana', (c) => solanaSummaryRoute(c.env));

  /** GET /v1/solana/:mint — one listed Solana mint: its last read, the multiplier in force, its last 50
   * uses and changes. 1 batch on SOL_DB. */
  app.get('/v1/solana/:mint', (c) => solanaMintRoute(c.env, c.req.param('mint'), new Date()));

  /** GET /search?q= — the search box, a plain GET form that works without JS: a 302 to the page
   * searchTarget picks (search.ts), 0 D1 statements. Never cached: the Cache API middleware only
   * stores 200s, which matters because its key drops the query string. */
  app.get('/search', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.redirect(searchTarget(c.req.query('q') ?? ''), 302);
  });

  /** GET /stock/:ticker — the stock's page is /t/{key}: a 301 for any spelling of a known stock, the
   * 404 page otherwise. 0 D1 for a stock in the static index; else one read of the B20 summary while B20
   * is on (a stock only Coinbase lists). */
  app.get('/stock/:ticker', async (c) => {
    const param = c.req.param('ticker');
    const found = STOCK_PARAM.test(param) ? await lookupStock(c.env, param, false) : undefined;
    if (!found) return c.html(renderStockNotFound(param), 404);
    return c.redirect(`/t/${found.stock.key}`, 301);
  });

  /** GET /v1/stock/:ticker — one stock across issuers as JSON, any spelling of the ticker. Budget:
   * 1 statement (readComparison), +1 per enabled producer. */
  app.get('/v1/stock/:ticker', async (c) => {
    const param = c.req.param('ticker');
    const found = STOCK_PARAM.test(param) ? await lookupStock(c.env, param, false) : undefined;
    if (!found) return errorJson(`No stock ${param.slice(0, 32)} in the issuer lists pegproof reads.`, 404);
    const cmp = await readComparison(c.env, new Date(), found.b20);
    const body = {
      ...stockJson(withCoinbase(found.stock, cmp.b20), { pillsFor: pillsForToken(cmp), coinbaseListDay: cmp.b20?.summary?.list.last_check_day ?? null }),
      // Beside the tokens, not among them: Solana is not in the comparison (spec 2026-12-02). No read.
      ...(solanaEnabled(c.env) ? { solana: solanaMintsOfStock(found.stock.key).map((m) => ({ issuer: m.issuer, symbol: m.symbol, mint: m.mint, json: `${CANONICAL_ORIGIN}/v1/solana/${m.mint}` })) } : {}),
    };
    return c.json(body, 200, { 'Cache-Control': 'public, max-age=60', 'Access-Control-Allow-Origin': '*' });
  });

  /** GET / — who controls tokenized stocks: the five questions per issuer, what happened, market
   * value. Budget: 1 statement (readComparisonData), +1 on the B20 database when B20_PUBLIC is on, +1
   * on the multiplier database when MULTIPLIER_PILL is on. */
  app.get('/', async (c) => {
    const now = new Date();
    const cmp = await readComparison(c.env, now);
    const rows = controlRows(cmp);
    // Coinbase's tokens join their stocks while B20 is on (no read: the comparison already read B20).
    const index = withCoinbaseIndex(stockIndex(), cmp.b20);
    const html = renderControlHome({ rows, events: eventsOf(cmp, catalogueLookAlikes()), figures: homeFigures(cmp, rows, now), now, stocks: exampleStocks(index), most: mostIssuers(index), solanaIssuers: solanaIssuers(c.env) });
    return c.html(html, 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /events — everything pegproof saw, newest first. Budget as / . */
  app.get('/events', async (c) => {
    const cmp = await readComparison(c.env, new Date());
    return c.html(renderEventsPage(eventsOf(cmp, catalogueLookAlikes(), cmp.data.snapshot?.control, cmp.b20?.summary?.uses)), 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /events/{issuer} — one issuer's events (the issuer pages link here). A path, not a query: the
   * cache key drops the query string. Budget as /events. Coinbase's follow the B20 switch. */
  app.get('/events/:issuer', async (c) => {
    const id = c.req.param('issuer') as IssuerId;
    if (!ISSUER_IDS.includes(id)) return c.html(renderEventsNotFound(), 404);
    const cmp = await readComparison(c.env, new Date());
    const events = eventsOf(cmp, catalogueLookAlikes(), cmp.data.snapshot?.control, cmp.b20?.summary?.uses).filter((e) => e.issuer === id);
    const note = id === 'coinbase' && !cmp.b20?.summary ? "Coinbase's results are shown with the first B20 report." : null;
    return c.html(renderEventsPage(events, { id, name: ISSUER_NAMES[id], note }), 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /compare — the five issuers' answers (controlRows), then the issuers' lists side by side
   * (stock-lists.ts), compiled in. Budget: readComparison, 1 statement, +1 on the B20 database and +1 on
   * the multiplier database when their switches are on (the lists reuse its B20 read). The query string
   * is ignored: the filters run in the page. */
  app.get('/compare', async (c) => {
    const cmp = await readComparison(c.env, new Date());
    const html = renderComparePage(listsTable(stockIndex(), cmp.b20), controlRows(cmp));
    return c.html(html, 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /compare.csv — the same rows as a CSV download. Budget: 0 statements; 1 on the B20 database when B20_PUBLIC is on (readB20). */
  app.get('/compare.csv', async (c) =>
    c.body(listsCsv(listsTable(stockIndex(), await readB20(c.env))), 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="pegproof-issuer-lists.csv"',
      'Cache-Control': 'public, max-age=60',
    })
  );

  /** GET /v1/issuers — the five issuer rows as JSON (free). Budget as / . */
  app.get('/v1/issuers', async (c) => {
    const cmp = await readComparison(c.env, new Date());
    return c.json(issuersJson(cmp), 200, { 'Cache-Control': 'public, max-age=60', 'Access-Control-Allow-Origin': '*' });
  });

  /** GET /robinhood — Robinhood's page, the homepage until the comparison. Budget: 2 statements, ≤4
   * rows — the site snapshot row, then `readHomeExtras` (site series row + latest report week);
   * nothing queries `public_token_summary` per token. */
  app.get('/robinhood', async (c) => {
    const now = new Date();
    const cmp = await readComparison(c.env, now);
    const snapshot = cmp.data.snapshot;
    if (!snapshot) return notMaterialized(c, 'pegproof — index', 'The index');
    const extras = await readHomeExtras(c.env.DB);
    const row = controlRows(cmp).find((r) => r.id === 'robinhood')!;
    const facts = ISSUER_FACTS.find((f) => f.issuer === 'robinhood')!;
    const events = eventsOf(cmp, catalogueLookAlikes(), snapshot.control).filter((e) => e.issuer === 'robinhood');
    const parts = { head: renderIssuerHead(row, `Robinhood Chain, ${RH_REGISTRY.length} stock tokens, checked every 10 minutes`), control: renderIssuerControl(row, facts), events: renderIssuerEvents('robinhood', row.name, events) };
    return c.html(renderIndexPage(snapshot, now, extras, new URL(c.req.url).origin, parts), 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /robinhood/tokens — every token's row, the table /robinhood cuts to its largest. Budget: 2
   * statements, as /robinhood's figures: the site snapshot row and `readHomeExtras`, read together. */
  app.get('/robinhood/tokens', async (c) => {
    const [snapshot, extras] = await Promise.all([readSiteSnapshot(c.env.DB), readHomeExtras(c.env.DB)]);
    if (!snapshot) return notMaterialized(c, 'pegproof — Robinhood’s tokens', 'The index');
    return c.html(renderTokensPage(snapshot, new Date(), extras), 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /robinhood/blocked — the addresses still blocked on Robinhood's tokens, from the record of
   * use in the site snapshot. Budget: 1 statement, the record of use alone (readSiteControl). */
  app.get('/robinhood/blocked', async (c) => {
    return c.html(renderBlockedPage(await readSiteControl(c.env.DB), new Date()), 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /status — how the collector has run (public_status_daily), the full-history counts and the
   * daily token list check. Budget: 2 statements — readStatus (the daily rows, all-days totals and
   * the list check state) and readSiteHistory (one field of the site snapshot). Before the status
   * migration is applied it is still a 200 page that says its data is not available yet. */
  app.get('/status', async (c) => {
    const status = await readStatus(c.env.DB);
    const history = await readSiteHistory(c.env.DB);
    return c.html(renderStatusPage(status, history, new Date()), 200, { 'Cache-Control': 'public, max-age=300' });
  });

  /** GET /tokens.csv — every token's row of the homepage as CSV, from the same snapshot row.
   * Budget: 1 statement. */
  app.get('/tokens.csv', async (c) => {
    const snapshot = await readSiteSnapshot(c.env.DB);
    return csvResponse(tokensCsv(snapshot?.tokens ?? []), 'pegproof-tokens.csv');
  });

  /** GET /reports — every frozen week, newest first. Budget: 1 statement, one row per week. */
  app.get('/reports', async (c) => {
    const rows = await readReportList(c.env.DB);
    return c.html(renderReportsList(rows), 200, { 'Cache-Control': 'public, max-age=300' });
  });

  /** GET /reports/:param — one frozen report (`2026-w41`) or its CSV (`2026-w41.csv`). Budget: 1
   * statement. A well-formed name with no report is a 200 "Not published" with the reason; only a
   * malformed name is a 404. */
  app.get('/reports/:param', async (c) => {
    const param = c.req.param('param');
    const isCsv = param.endsWith('.csv');
    const key = isCsv ? param.slice(0, -4) : param;
    if (!isReportKey(key)) {
      if (isCsv) return c.text('No such report.', 404);
      return c.html(
        renderLayout('pegproof — no such report', `<p class="muted">"${escapeHtml(key)}" is not a report name. Reports are named by market week, like 2026-w41.</p>`, {}),
        404
      );
    }
    const { firstWeek, rows } = await readReport(c.env.DB, key);
    const row = rows.find((r) => r.week === key) ?? null;
    if (isCsv) {
      if (!row) return c.text(`No published report ${key}.`, 404);
      return csvResponse(tokensCsv(row.report.tokens), `pegproof-report-${key}.csv`);
    }
    if (!row) {
      return c.html(renderReportNotPublished(key, notPublishedReason(key, firstWeek, new Date().toISOString())), 200, { 'Cache-Control': 'public, max-age=300' });
    }
    const corrections = rows.filter((r) => r.supersedes === key);
    return c.html(renderReportPage(row, corrections, new URL(c.req.url).origin), 200, { 'Cache-Control': 'public, max-age=3600' });
  });

  /** GET /t/:param: a ticker or exact address; an impostor only by address; a stock Robinhood does
   * not list by its key. Budget for a Robinhood token: 4 statements (summary, readComparison for the
   * stock block, events, series), ≤117 rows (112 measured at the event cap), +1 on the B20 and the
   * multiplier databases when their switches are on. A stock-only page: 1 statement (readComparison).
   * A param the static index does not name, and an address no static list holds, read the B20 summary
   * once when B20 is on (a stock only Coinbase lists, by key or name; a Coinbase token's address, a 301
   * to its stock); the other branches read no D1, nor does a non-canonical param (404 before resolution:
   * resolveToken trims, so `ADBE%0A` would otherwise be a cache key of its own that reads D1). */
  app.get('/t/:param', async (c) => {
    const param = c.req.param('param');
    // A Solana mint on Ondo's or xStocks' list: its stock's page, at its On Solana section (the search
    // box sends any text here, so a pasted mint lands there too).
    const solanaStock = solanaEnabled(c.env) && SOLANA_ADDRESS.test(param) ? stockOfSolanaMint(param) : undefined;
    if (solanaStock) return c.redirect(`/t/${solanaStock}#on-solana`, 301);
    if (!isCanonicalTokenParam(param)) return c.html(renderUnknownToken(param, suggestionsForNonCanonical(param)), 404);
    const resolution = resolveToken(param);

    if (resolution.kind === 'impostor') {
      return c.html(renderImpostorPage(resolution.entry), 200, { 'Cache-Control': 'public, max-age=60' });
    }

    if (resolution.kind === 'candidates') return c.html(renderAmbiguousTicker(resolution.candidates), 200);

    if (resolution.kind === 'unknown' && isCanonicalAddress(param)) {
      // Another issuer's token, or a copy of one: answered from registry.gen.ts alone, like an impostor.
      const other = resolveOtherIssuer(param);
      if (other?.kind === 'listed') return c.html(renderIssuerListedPage(other.token), 200, { 'Cache-Control': 'public, max-age=60' });
      if (other?.kind === 'look-alike') return c.html(renderIssuerLookAlikePage(other.copy, other.copied), 200, { 'Cache-Control': 'public, max-age=60' });
      // On another issuer's published list on a chain this page does not read (Ethereum, BNB Chain).
      const listed = lookupAddress(param);
      if (listed.matches.length > 0) return c.html(renderListedElsewherePage(listed), 200, { 'Cache-Control': 'public, max-age=60' });
      // A Coinbase token on Base: its stock's page, as for its ticker.
      const coinbaseKey = await coinbaseTokenKey(c.env, param);
      if (coinbaseKey) return c.redirect(`/t/${coinbaseKey}`, 301);
    }

    // A stock Robinhood does not list (HOOD), or one only Coinbase lists: the stock-only page, at the
    // stock key's spelling.
    if (resolution.kind === 'unknown' && !isCanonicalAddress(param)) {
      const found = await lookupStock(c.env, param, true);
      if (found) {
        if (param !== found.stock.key) return c.redirect(`/t/${found.stock.key}`, 301);
        const now = new Date();
        // Solana's batch is on its own database: read beside the comparison, not after it.
        const [cmp, solana] = await Promise.all([readComparison(c.env, now, found.b20), solanaForStock(c.env, found.stock.key, now)]);
        const view = { ...stockView(withCoinbase(found.stock, cmp.b20), cmp, now), solana };
        return c.html(renderStockOnlyPage(view, now), 200, { 'Cache-Control': 'public, max-age=60' });
      }
    }

    // A canonical address that resolved to nothing is the address check's "not in the registry".
    if (resolution.kind === 'unknown') return c.html(renderUnknownToken(param, resolution.suggestions, isCanonicalAddress(param)), 404);

    const entry = resolution.entry;
    // Looked up by address; `summary.token_id` is the D1 id the later reads use.
    const summary = await readTokenPageSummary(c.env.DB, entry.address);
    // The stock block (every issuer's version) does not wait for Robinhood's token to be processed.
    const now = new Date();
    const stock = stockOfToken(entry.address);
    const [cmp, solana] = await Promise.all([readComparison(c.env, now), stock ? solanaForStock(c.env, stock.key, now) : null]);
    const view = stock ? { ...stockView(withCoinbase(stock, cmp.b20), cmp, now), solana } : null;
    const stockTop = view ? renderStockTop(view, now) : '';
    const coinbaseDetail = view ? renderCoinbaseDetail(view) : '';
    if (!summary) {
      const opts = view ? { contents: stockContents(view), current: '/compare' } : {};
      return c.html(renderLayout(`pegproof — ${entry.ticker}`, `${stockTop}${coinbaseDetail}<p class="muted">This token is not processed yet.</p>`, opts), 200, { 'Cache-Control': 'public, max-age=60' });
    }
    const events = await readEventsPage(c.env.DB, summary.token_id, RECENT_EVENTS, null);
    const series = await readTokenSeries(c.env.DB, summary.token_id);
    const page = renderTokenPage(entry, summary, events, impostorsOf(entry.address), now, {
      series,
      origin: new URL(c.req.url).origin,
      stockTop,
      coinbaseDetail,
      solana: Boolean(view?.solana),
    });
    return c.html(page, 200, { 'Cache-Control': 'public, max-age=60' });
  });

  /** GET /t/:param/series.csv — the token's daily series as CSV. Budget: 2 statements
   * (readTokenSummary for the id, readTokenSeries); an unknown token, an impostor or a non-canonical
   * param is a 404. */
  app.get('/t/:param/series.csv', async (c) => {
    const param = c.req.param('param');
    const resolution = isCanonicalTokenParam(param) ? resolveToken(param) : null;
    if (resolution?.kind !== 'token') return c.text('No tracked token with that ticker or address.', 404);
    const summary = await readTokenSummary(c.env.DB, resolution.entry.address);
    const series = summary ? await readTokenSeries(c.env.DB, summary.token_id) : null;
    return csvResponse(seriesCsv(series), `pegproof-${resolution.entry.ticker}-daily.csv`);
  });

  /** GET /t/:param/verify.sh — a POSIX sh script that re-reads the token's figures from the chain at
   * the block this page read them and prints MATCH, DIFFERS or NOT CHECKED for each. Budget: 1 statement
   * (readTokenPageSummary, the token page's own summary statement); an unknown token, an impostor,
   * a non-canonical param, a token with no summary or one never measured is a 404. */
  app.get('/t/:param/verify.sh', async (c) => {
    const param = c.req.param('param');
    const resolution = isCanonicalTokenParam(param) ? resolveToken(param) : null;
    if (resolution?.kind !== 'token') return c.text('No tracked token with that ticker or address.', 404);
    const entry = resolution.entry;
    const summary = await readTokenPageSummary(c.env.DB, entry.address);
    if (!summary || summary.state_as_of_block === null || summary.total_supply === null) {
      return c.text(`${entry.ticker} is not measured yet, so there is nothing to check.`, 404);
    }
    const feed = feedForToken(entry.address);
    const script = verifyScript({
      ticker: entry.ticker,
      address: entry.address,
      decimals: entry.decimals,
      block: summary.state_as_of_block,
      totalSupply: summary.total_supply,
      uiMultiplier: summary.ui_multiplier,
      feed: feed ? { address: feed.feed, decimals: feed.decimals } : null,
      priceAnswer: feed ? summary.price_answer : null,
      pricePaused: feed ? summary.price_paused : null,
    });
    if (script === null) return c.text('A check script cannot be built for this token.', 500);
    return c.body(script, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
  });

  // Any address no route answers: a page with the menu and search for people, JSON for programs.
  app.notFound((c) =>
    isProgramPath(c.req.path)
      ? c.json({ error: 'Not found.' }, 404, { 'Cache-Control': 'no-store' })
      : c.html(renderNotFoundPage(), 404, { 'Cache-Control': 'no-store' })
  );

  return app;
}

const app = buildApp();

export default {
  fetch(request: Request, env: Env, ctx?: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
};
