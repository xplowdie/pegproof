/**
 * GET /docs: the static API contract page, no D1. Every route is free (payments.ts); the kind table
 * comes from token-page.ts's KIND_LABEL. PARTIAL_SLACK_BLOCKS is restated, because importing
 * materialize.ts would pull D1 writes into this worker; test/docs-restated-numbers.test.ts keeps
 * it equal. test/pages.test.ts checks DOCUMENTED_DECIMALS against the registry and the
 * Cache-Control table against the real headers.
 */
import { DOCUMENTED_DECIMALS, formatBlockCount } from './render/format.js';
import { headingContents, renderLayout } from './render/layout.js';
import { KIND_LABEL } from './render/token-page.js';
import { escapeHtml } from './render/layout.js';
import { addressAnswer } from './address.js';
import { REGISTRY_AS_OF } from './registry.gen.js';
import { otherIssuerNames } from './issuers.js';
import { toolsFor } from './mcp/tools.js';
import { MCP_RATE_LIMIT_PER_MINUTE } from './render/privacy-page.js';

/** collector/src/materialize.ts's PARTIAL_SLACK_BLOCKS, restated (see above). */
export const PARTIAL_SLACK_BLOCKS = 36_000;

export { DOCUMENTED_DECIMALS };

/** PUBLIC_LIMITER's limit per key and minute (wrangler.jsonc `ratelimits`), as /docs states it.
 * test/pages.test.ts checks the two agree. */
const REQUESTS_PER_MINUTE = 100;

function envelopeSection(): string {
  return `<h2 id="common-envelope">Common envelope</h2>
<p>Every data route wraps its result in the same envelope:</p>
<pre><code>{
  "data": ...,
  "state_as_of_block": number | null,
  "state_as_of_time": string | null,
  "ledger_as_of_block": number,
  "ledger_coverage": { "h24": "complete" | "partial" | "gap", "d7": "complete" | "partial" | "gap" },
  "market_state": "open" | "closed" | "holiday",
  "flags": string[]
}</code></pre>
<div class="table-scroll">
<table>
<thead><tr><th>Field</th><th>What it means</th></tr></thead>
<tbody>
<tr><td><code>data</code></td><td>the route's own payload — the exact shape differs per route (see the tables below).</td></tr>
<tr><td><code>state_as_of_block</code><br><code>state_as_of_time</code></td><td>the last confirmed on-chain balance (the most recent successful snapshot) for this token — <code>null</code> when the token is not measured yet, never an invented value in place of <code>null</code>.</td></tr>
<tr><td><code>ledger_as_of_block</code></td><td>the block up to which this token&#39;s events are included in the aggregates (<code>events_24h</code>/<code>events_7d</code>/<code>ledger_coverage</code>). It can trail the newest event already recorded for the token, so it never promises more coverage than the aggregates have at this moment.</td></tr>
<tr><td><code>ledger_coverage</code></td><td>see the dedicated section below — it is not a freshness guarantee.</td></tr>
<tr><td><code>market_state</code></td><td><code>open</code> / <code>closed</code> / <code>holiday</code> — an independent market-state axis; the market can be closed even when collection is perfectly up to date, and it never masks a real interruption in <code>ledger_coverage</code> or <code>flags</code>.</td></tr>
<tr><td><code>flags</code></td><td>the active flags on this token — an empty list when there are none; factual vocabulary, never an accusation.</td></tr>
</tbody>
</table>
</div>
<p><strong>Why there are two separate "as of" values, not one:</strong> <code>state_as_of_*</code> describes the last successful balance snapshot; <code>ledger_as_of_block</code> describes how far the token&#39;s events are included in the aggregates. The two advance independently, at different rates — a consumer who conflates them may believe the event ledger covers more than the published aggregates actually cover at that moment.</p>`;
}

function kindSection(): string {
  return `<h2 id="the-kind-enum">The <code>kind</code> enum</h2>
<p>Every event in the ledger has a <code>kind</code> from the fixed vocabulary — the same word appears on the public pages:</p>
<div class="table-scroll">
<table>
<thead><tr><th><code>kind</code></th><th>Word used on the pages</th></tr></thead>
<tbody>
${Object.entries(KIND_LABEL)
  .map(([kind, { word }]) => `<tr><td><code>${kind}</code></td><td>${word}</td></tr>`)
  .join('\n')}
<tr><td><code>transfer</code></td><td>not shown: an ordinary transfer between wallets, not issuance</td></tr>
<tr><td>any other value</td><td>other: a kind added later that the pages do not know yet</td></tr>
</tbody>
</table>
</div>`;
}

function unitsSection(): string {
  return `<h2 id="units">Units</h2>
<p>All amounts are in raw units, with <code>decimals=${DOCUMENTED_DECIMALS}</code> (like any standard ERC20 contract) — never pre-divided by the decimals before being put in <code>data</code>. <code>ui_multiplier</code> is scaled by <code>1e18</code> (fixed point): a <code>ui_multiplier</code> of <code>1000000000000000000</code> means a multiplier of 1.0×. The exact formula for the shares outstanding shown on the public pages:</p>
<pre><code>shares outstanding = total_supply × ui_multiplier / 1e18</code></pre>`;
}

function coverageSection(): string {
  return `<h2 id="what-ledger-coverage-promises-and-what-it-does-not-promise">What <code>ledger_coverage</code> promises and what it does not promise</h2>
<p>Coverage compares the token&#39;s <code>ledger_as_of_block</code> with the chain head as the collector last observed it, not with how far collection has read: collection that has stalled cannot make its own backlog look complete. <code>complete</code> tolerates about one hour of lag (${formatBlockCount(PARTIAL_SLACK_BLOCKS)} blocks, at this chain's nominal ~0.1s/block) between that head and <code>ledger_as_of_block</code>; beyond it the value is <code>partial</code>. If the collector could not read the chain head at all, coverage is <code>partial</code> too: a ledger that could not be compared with the chain is never called complete. <code>gap</code> means an unresolved interruption that overlaps the window in question (24h or 7 days) and takes precedence over both.</p>
<p><strong><code>ledger_coverage: complete</code> is not a freshness guarantee.</strong> It only means "within the tolerance of the chain head the collector last saw", not "updated right now". Real freshness is read from the dated figures in the envelope — <code>state_as_of_time</code>, <code>ledger_as_of_block</code> — plus the block lag computed from them; never from the word <code>complete</code> alone.</p>`;
}

function versioningAndErrorsSection(): string {
  return `<h2 id="versioning">Versioning</h2>
<p>The JSON data routes are prefixed <code>/api/v1</code>; the free citable-series routes are under <code>/v1</code> (see the dedicated section) and carry their own <code>schema_version</code>. A breaking change gets a new prefix (<code>/api/v2</code>); <code>/api/v1</code> is never changed retroactively under an existing consumer.</p>
<h2 id="errors">Errors</h2>
<p>While the public surface is stopped, every route answers with a <code>503</code> JSON <code>{ "error": "..." }</code> (with a <code>Retry-After</code> header), whether that route normally answers with JSON or HTML — it is a stop of the whole public surface, not an error specific to one route. Outside that case, the shape of an error depends on the kind of route:</p>
<ul>
<li>JSON data routes (<code>/health</code>, <code>/v1/series*</code>, <code>/v1/address/{address}</code> and the <code>/api/v1/*</code> routes) answer any error with JSON of the form <code>{ "error": "..." }</code> and the correct status code.</li>
<li>HTML pages (<code>/</code>, <code>/t/{ticker|address}</code>) answer an error with a readable HTML page, never with JSON — for example a <code>404</code> with suggestions for an unknown ticker: someone who mistyped a ticker deserves a readable page, not a JSON blob.</li>
</ul>
<p>In both cases the status code is meaningful and can be checked by a script regardless of the body shape: <code>200</code> success, <code>404</code> does not exist, <code>503</code> public surface temporarily stopped.</p>
<h2 id="token-resolution">Token resolution</h2>
<p>A token is identified by ticker or by its exact address — never by an internal numeric id, which is not a stable public identifier. An ambiguous ticker (used by several tokens) returns <code>200</code> with candidates; an unknown ticker returns <code>404</code> with suggestions. On the <code>/api/v1/</code> routes, a parameter that is not exactly a ticker or a <code>0x</code> address of 40 hex digits (surrounding whitespace or control characters included) returns <code>400</code> and is never trimmed into a match. A known look-alike is never resolved by ticker; its classification is visible for free only at its exact address. <code>impostor</code> in the API is a look-alike on the pages; <code>unknown</code> means the contract&#39;s identity is not resolved.</p>`;
}

function corsCacheEtagSection(): string {
  return `<h2 id="cors-cache-etag">CORS, cache, ETag</h2>
<p>Every free GET route answers with <code>Access-Control-Allow-Origin: *</code> — it can be consumed directly from a browser, from any origin, with no intermediate proxy. Every free response also carries a route-specific <code>Cache-Control</code> (the number of seconds reflects how often that route's data actually changes) plus a stable <code>ETag</code> over the serialized body: the same request repeated with an <code>If-None-Match</code> header gets a bodiless <code>304</code> instead of the same bytes being resent. A <code>304</code> response does not resend <code>Cache-Control</code> (standard HTTP behavior) — a consumer reading directly from <code>fetch()</code>, without an intermediate HTTP cache that keeps the original value, must retain the <code>Cache-Control</code> from the last <code>200</code> response rather than expect it on every <code>304</code>. The <code>/api/v1/</code> routes are never answered <code>304</code>: they always send the body.</p>`;
}

function freeRoutesSection(solana = false): string {
  return `<h2 id="free-routes">Free routes</h2>
<div class="table-scroll">
<table>
<thead><tr><th>Route</th><th><code>Cache-Control</code></th></tr></thead>
<tbody>
<tr><td><code>GET /</code></td><td>60s</td></tr>
<tr><td><code>GET /tokens.csv</code></td><td>300s</td></tr>
<tr><td><code>GET /reports</code></td><td>300s</td></tr>
<tr><td><code>GET /reports/{week}</code></td><td>3600s (300s while not published)</td></tr>
<tr><td><code>GET /reports/{week}.csv</code></td><td>300s</td></tr>
<tr><td><code>GET /t/{ticker|address}</code></td><td>60s</td></tr>
<tr><td><code>GET /t/{ticker|address}/series.csv</code></td><td>300s</td></tr>
<tr><td><code>GET /t/{ticker|address}/verify.sh</code></td><td>300s</td></tr>
<tr><td><code>GET /v1/address/{address}</code></td><td>3600s</td></tr>
<tr><td><code>GET /v1/lookup/{address}</code></td><td>3600s</td></tr>
<tr><td><code>GET /v1/stock/{ticker}</code></td><td>60s</td></tr>
<tr><td><code>GET /v1/issuers</code></td><td>60s</td></tr>
${solana ? '<tr><td><code>GET /v1/solana</code></td><td>60s</td></tr>\n<tr><td><code>GET /v1/solana/{mint}</code></td><td>60s</td></tr>\n' : ''}<tr><td><code>GET /health</code></td><td>60s</td></tr>
<tr><td><code>GET /status</code></td><td>300s</td></tr>
<tr><td><code>GET /docs</code></td><td>3600s</td></tr>
<tr><td><code>GET /methodology</code></td><td>3600s</td></tr>
<tr><td><code>GET /methodology.md</code></td><td>3600s (the same document as Markdown)</td></tr>
<tr><td><code>GET /llms.txt</code></td><td>3600s (a summary for language models, llmstxt.org format)</td></tr>
<tr><td><code>GET /openapi.json</code></td><td>3600s (the JSON data routes and the address lookup, OpenAPI 3.1)</td></tr>
<tr><td><code>GET /.well-known/mcp.json</code></td><td>3600s (the MCP server card: endpoint and tools)</td></tr>
<tr><td><code>GET /mcp/server-card</code></td><td>3600s (the MCP server card in the extension&#39;s format: name, version and endpoint, no tools)</td></tr>
<tr><td><code>GET /.well-known/ai-catalog.json</code></td><td>3600s (a catalog for agent directories: the MCP server and the API; also at <code>/.well-known/ard.json</code>)</td></tr>
<tr><td><code>POST /mcp</code></td><td>— (the MCP server, see <a href="#mcp">MCP server</a>; never cached)</td></tr>
<tr><td><code>GET /search?q=</code></td><td>— (a redirect to <code>/t/{q}</code>, never cached)</td></tr>
<tr><td><code>GET /registry.json</code>, <code>GET /registry.csv</code>, <code>GET /robots.txt</code></td><td>— (static files with their own cache headers)</td></tr>
</tbody>
</table>
</div>
<ul>
<li><code>/reports/{week}</code> serves the frozen report as stored, never recomputed. A week with no report answers <code>200</code> "Not published" with the reason; a malformed or impossible name is a <code>404</code>.</li>
<li><code>/t/{ticker|address}/verify.sh</code> is a POSIX sh script (curl and bc only) that re-reads the token&#39;s supply, multiplier, price and paused flag with <code>eth_call</code> at the block the page read them and prints MATCH or DIFFERS for each, or NOT CHECKED when the node gives no answer. Then it prints the shares and the value estimate they give. Plain text; run it with <code>curl -fsSL …/verify.sh | sh</code>, or read it first.</li>
</ul>`;
}

/** Written for free only (payments.ts): turning payments on means writing the prices back here. */
function dataRoutesSection(): string {
  return `<h2 id="json-data-routes">JSON data routes</h2>
<p>Free, with no account and no API key, like every route here: the same facts as the pages and <code>/registry.json</code>, in structured form. They answer <code>GET</code> only: any other method gets a <code>405</code> with <code>Allow: GET, OPTIONS</code>, and a browser's CORS preflight is answered. Every response, errors included, carries <code>Access-Control-Allow-Origin: *</code>. Like every route, they count toward the limit of ${REQUESTS_PER_MINUTE} requests a minute per client IP; over it a request gets a <code>429</code> with <code>Retry-After</code>.</p>
<div class="table-scroll">
<table>
<thead><tr><th>Route</th><th>Content</th></tr></thead>
<tbody>
<tr><td><code>GET /api/v1/token/{address|ticker}</code></td><td>the summary row, with <code>history</code>: the hourly check of its supply against its full mint and burn history (<code>status</code> <code>match</code> / <code>mismatch</code> / <code>ledger-behind</code>, <code>diff</code>, <code>snap_block</code> the block compared, <code>checked_at</code>; <code>null</code> before the first check); and the look-alike classification if the address is one</td></tr>
<tr><td><code>GET /api/v1/token/{...}/events?limit≤100&amp;cursor=</code></td><td>events keyset-paginated on (block, log_index), opaque cursor</td></tr>
<tr><td><code>GET /api/v1/incidents?limit≤100&amp;type=&amp;token=&amp;cursor=</code></td><td>factual feed of integrity incidents; <code>type=integrity</code> (default: R0 divergences and rebaselines), <code>operational</code> (collector errors) or <code>all</code>; an unknown value gets <code>400</code>, not the default. Across every token, <code>ledger_as_of_block</code> and <code>ledger_coverage</code> in the envelope describe the weakest token; <code>state_as_of_*</code> are <code>null</code>. With <code>token</code> (ticker or address), only that token&#39;s incidents, and the envelope is that token&#39;s, as on its other routes. <code>cursor</code> takes the previous page&#39;s <code>next_cursor</code>, set only on a full page.</td></tr>
<tr><td><code>GET /api/v1/snapshot/{...}?block=N</code></td><td>snapshot ≤ block N</td></tr>
</tbody>
</table>
</div>
<p>A request for an ambiguous ticker, on any of the three per-token routes above, returns <code>200</code> with the list of candidates (<code>data.candidates[]</code>): a real response, not an error. On <code>GET /api/v1/token/{...}</code>, a known look-alike address returns <code>200</code>, with its classification; on <code>/events</code> and <code>/snapshot</code>, the same address returns <code>404</code>: this project tracks no event ledger or balance history for a look-alike. A real, known token that is not processed yet, or a snapshot request for which no confirmed row exists at or before the requested block, also returns <code>200</code>, with no financial data (<code>events: []</code>, <code>snapshot: null</code>, etc.).</p>`;
}

function seriesSection(): string {
  return `<h2 id="citable-series-free">Citable series (free)</h2>
<p>Two free routes, no account, that publish the daily history of the token supply, made to be cited. They live under <code>/v1/series</code>, apart from the <code>/api/v1/*</code> data routes.</p>
<div class="table-scroll">
<table>
<thead><tr><th>Route</th><th>Content</th><th><code>Cache-Control</code></th></tr></thead>
<tbody>
<tr><td><code>GET /v1/series</code></td><td>manifest: every tracked token — <code>ticker</code>, <code>address</code>, <code>state_as_of_block</code>, <code>state_as_of_time</code>, <code>ledger_coverage</code>, <code>events_24h</code>, <code>events_7d</code>, <code>flags</code>, <code>history</code> (the token's full-history check: <code>status</code> <code>match</code> / <code>mismatch</code> / <code>ledger-behind</code>, <code>diff</code>, <code>checked_at</code>, or <code>null</code> before the first check). Built from the per-token summaries; the response grows with the number of tokens. In the envelope, <code>ledger_as_of_block</code> and <code>ledger_coverage</code> describe the weakest token; <code>state_as_of_*</code> are <code>null</code>.</td><td>3600s</td></tr>
<tr><td><code>GET /v1/series/{ticker|address}?limit=N</code></td><td>a token's snapshot history, newest first: <code>ts</code>, <code>block</code>, <code>total_supply</code>, <code>treasury_balance</code>, <code>ui_multiplier</code>, <code>finalized</code>, plus the token's <code>history</code>. <code>limit</code>: default 400, maximum 400 — above the maximum it is cut to 400, not rejected; a non-numeric value or one &lt;1 becomes 1, as on the <code>/api/v1/</code> routes.</td><td>3600s</td></tr>
</tbody>
</table>
</div>
<p><code>finalized</code> appears on every point and is never hidden: a snapshot with <code>finalized: false</code> can still change — whoever cites a figure must see that. The token is resolved as on the <code>/api/v1/</code> routes: ticker or exact address, a <code>404</code> JSON <code>{ "error": "..." }</code> for an unknown token or a look-alike, <code>200</code> with candidates for an ambiguous ticker, <code>200</code> with an empty series for a token that is not processed yet.</p>
<p><strong>The <code>citation</code> block</strong> — present only on these two routes, added to the common envelope, so that a figure copied elsewhere keeps its provenance:</p>
<pre><code>"citation": {
  "schema_version": "1",
  "license": "CC-BY-4.0",
  "publisher": "pegproof",
  "canonical_url": "...",   // the request URL, without the query string
  "cite_as": "...",         // ready-to-paste citation: publisher, series, date (UTC), URL
  "methodology_url": "...", // the methodology, /methodology
  "source": "..."           // figures are read directly from Robinhood Chain logs
}</code></pre>
<p><code>schema_version</code> is a string and changes only on a breaking change; an added field does not change it. The date in <code>cite_as</code> is the day the body was generated — a cached response can be up to an hour old.</p>`;
}

/** Example addresses for the lookup section: a registry token (ADBE), a catalogued look-alike of
 * NVDA, a catalogued address that is not classified (NVIDIA Robinhood Coin), and an address in
 * neither list, then Ondo's NVDAon (another issuer's listed token) and a copy of Ondo's BMNRon.
 * test/address.test.ts checks each example against the route. */
const ADDRESS_EXAMPLES = [
  '0x232b8ed6377be97813853b0ac104c4cda8378d1b',
  '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3',
  '0x72EAd0C700F07B645a8f91badd82be5C545b9D37',
  '0x1111111111111111111111111111111111111111',
  '0xf1b95ae4e7700b962714702ea53784dc8492a856',
  '0x05d8e73787acd02c70a9c43dd6f0443e3b8d3d77',
] as const;

/** A sample `robinhood_list_checked` for the examples (the route reads the real one from D1). */
const SAMPLE_LIST_CHECK = { at: `${REGISTRY_AS_OF}T00:05:12.000Z`, consecutive_failures: 0 };

function addressExample(address: string): string {
  return `<pre class="address-example"><code>${escapeHtml(JSON.stringify(addressAnswer(address, SAMPLE_LIST_CHECK), null, 2))}</code></pre>`;
}

/** The tools the server lists (tools.ts toolsFor): the Solana ones only while the Solana reading is on. */
function mcpSection(solana: boolean): string {
  const rows = toolsFor(solana).map((t) => `<tr><td><code>${t.name}</code></td><td>${escapeHtml(t.title)}</td></tr>`).join('\n');
  return `<h2 id="mcp">MCP server</h2>
<p><code>POST /mcp</code> is an MCP server for agents (Streamable HTTP, stateless, JSON answers). Every tool is free: the address lookups, a token search, ${solana ? '<code>GET /v1/solana</code> and <code>/v1/solana/{mint}</code> as tools, ' : ''}and the four <code>/api/v1/</code> routes as tools with the same answers. The tools state what the chain shows and give no buy or sell advice. The server card is <code>GET /.well-known/mcp.json</code>. To add it to Claude or another assistant, with example requests and what to do when a call is refused: <a href="/docs/mcp">the MCP server guide</a>. It has its own limit of ${MCP_RATE_LIMIT_PER_MINUTE} requests a minute per client IP.</p>
<div class="table-scroll">
<table>
<thead><tr><th>Tool</th><th>What it answers</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
</div>`;
}

/** The comparison's free JSON: an address across issuers, one stock, the five issuers. */
function comparisonSection(solana = false): string {
  return `<h2 id="comparison">The comparison (free)</h2>
<p><code>GET /v1/lookup/{address}</code> returns every published list that includes an address: Robinhood&#39;s registry (checked on-chain) and each issuer&#39;s own list, one match per chain, with the list&#39;s source and the day it was copied, or the token a catalogued look-alike imitates. Same well-formed address rule as <code>/v1/address</code>; 0 database reads; <code>Cache-Control</code> 3600s.</p>
<p><code>GET /v1/stock/{ticker}</code> returns every tokenized version of one US-listed stock that pegproof reads (any spelling of the ticker), one entry per contract with its issuer, chains, list source and date, and its five checks: for each, the state (<code>green</code> adds up, <code>red</code> exception, <code>open</code> open question, <code>grey</code> not checked yet), the counts and what it is as of. An unknown stock is a <code>404</code>. <code>Cache-Control</code> 60s.${solana ? ' While pegproof reads Solana, <code>solana</code> lists the stock&#39;s tokens there on Ondo&#39;s and xStocks&#39; lists (issuer, symbol, mint and its JSON at <code>/v1/solana/{mint}</code>), beside <code>tokens</code>: they are not in the comparison.' : ''}</p>
<p><code>GET /v1/issuers</code> returns the five issuers largest first, each with its value and the value&#39;s source and time (market data pegproof does not check), its five checks with counts and as-of, and the day its facts were read. <code>Cache-Control</code> 60s.</p>`;
}

function addressSection(): string {
  const [registered, lookAlike, cataloguedUnknown, unlisted, issuerListed, issuerLookAlike] = ADDRESS_EXAMPLES;
  return `<h2 id="address-lookup">Address lookup (free)</h2>
<p><code>GET /v1/address/{address}</code> says whether one Robinhood Chain address is a token in the pegproof registry (Robinhood&#39;s own Stock Token list, checked on-chain), a known look-alike, or neither, and whether another issuer of stock tokens lists it in its own published contract list (today ${escapeHtml(otherIssuerNames())}). Free, no account; the status is answered from the registry alone. Every well-formed address gets a <code>200</code>; anything other than <code>0x</code> followed by 40 hex digits (either case) is a <code>400</code> <code>{ "error": "..." }</code>, never trimmed into a match. The status changes only when the registry is rebuilt; <code>Cache-Control</code> is 3600s.</p>
<div class="table-scroll">
<table>
<thead><tr><th>Field</th><th>What it means</th></tr></thead>
<tbody>
<tr><td><code>address</code></td><td>the address asked about, in checksummed mixed case (<code>/registry.json</code> lists addresses in lowercase).</td></tr>
<tr><td><code>chain_id</code></td><td>always <code>4663</code>, Robinhood Chain.</td></tr>
<tr><td><code>status</code></td><td><code>official</code>: the address is a token in the pegproof registry. <code>look-alike</code>: another contract whose symbol is a registry ticker and that pegproof&#39;s catalogue classifies as an imitation of a registry token, or a contract that copies the name and symbol of a token another issuer lists (see <code>imitates</code>). <code>unknown</code>: anything else — not in the registry, and either not in the catalogue or in it without that classification. Another issuer&#39;s token is <code>unknown</code> too, since it is not a Robinhood Stock Token; <code>issuer_list</code> says who lists it.</td></tr>
<tr><td><code>catalogued</code></td><td><code>unknown</code> only: <code>true</code> when the address is in pegproof&#39;s look-alike catalogue but not classified (its identity is not resolved; its page says what is known), <code>false</code> when it is in neither list.</td></tr>
<tr><td><code>ticker</code>, <code>name</code></td><td>for a registry token, the registry&#39;s ticker and name; for a catalogued address (<code>look-alike</code>, or <code>unknown</code> with <code>catalogued: true</code>), the ticker and name the contract itself reports on-chain, as catalogued; <code>null</code> when <code>catalogued</code> is <code>false</code>.</td></tr>
<tr><td><code>imitates</code></td><td>look-alikes only: the token it copies, <code>{ "ticker", "address" }</code> for a registry token; for another issuer&#39;s token it also has <code>issuer</code> (such as <code>"ondo"</code>), and <code>ticker</code> and <code>address</code> are as that issuer lists them. No <code>issuer</code> means a registry token.</td></tr>
<tr><td><code>issuer_list</code></td><td>only on an <code>unknown</code> address that another issuer lists in its own published contract list for Robinhood Chain: <code>issuer</code>, the <code>ticker</code> and <code>name</code> as listed, <code>source</code> (the list) and <code>as_of</code> (the date pegproof copied it and checked each address on-chain). pegproof does not check that token&#39;s supply; absent on every other answer.</td></tr>
<tr><td><code>registry_as_of</code></td><td>date the registry data was last rebuilt: the <code>as_of</code> of the registry build that answered, the same value as in <code>/registry.json</code>. It is not when the registry was last compared with Robinhood&#39;s list; see the next field.</td></tr>
<tr><td><code>robinhood_list_checked</code></td><td>the daily comparison of the registry with Robinhood&#39;s published Stock Token list: <code>at</code>, the UTC timestamp of the last successful comparison, or <code>null</code> if none has succeeded yet, and <code>consecutive_failures</code>, the daily checks that have failed since. <code>null</code> when no check has been recorded. The examples below show a sample value.</td></tr>
<tr><td><code>source</code></td><td>the registry file this answer comes from.</td></tr>
<tr><td><code>page</code></td><td>registry tokens, catalogued addresses and addresses with <code>issuer_list</code> only: the address&#39;s page on <code>https://pegproof.com</code>.</td></tr>
<tr><td><code>note</code></td><td><code>unknown</code> only: what that status does and does not mean.</td></tr>
</tbody>
</table>
</div>
<p>Fields are only added, never renamed or removed, within <code>/v1</code>. A registry token:</p>
${addressExample(registered)}
<p>A look-alike:</p>
${addressExample(lookAlike)}
<p>A catalogued address that is not classified:</p>
${addressExample(cataloguedUnknown)}
<p>An address in neither list:</p>
${addressExample(unlisted)}
<p>Another issuer&#39;s token (Ondo&#39;s NVDAon):</p>
${addressExample(issuerListed)}
<p>A copy of another issuer&#39;s token (Ondo&#39;s BMNRon):</p>
${addressExample(issuerLookAlike)}
<p><strong>Labelling many tokens:</strong> cache <a href="/registry.json"><code>/registry.json</code></a> and check membership locally; use <code>/v1/address</code> for single lookups. <code>/registry.json</code> lists the registry tokens only (lowercase <code>address</code>, <code>ticker</code>, <code>name</code>, and <code>status</code>, which there means the token&#39;s listing state, such as <code>active</code>); look-alikes are not in it, so an address that is not in <code>/registry.json</code> may still be a catalogued look-alike, and <code>/v1/address</code> tells the two apart.</p>`;
}

function healthHonestySection(): string {
  return `<h2 id="what-health-reports">What <code>/health</code> reports</h2>
<p><code>/health</code> reports <code>live</code> / <code>degraded</code> / <code>paused</code> from the age of the data, not from how often collection succeeds. It is also <code>degraded</code> while a declared ledger gap overlaps the last seven days of blocks; <code>open_gaps</code> counts those gaps.</p>`;
}

/** The page in four sentences, each a statement of the section it links. */
const IN_SHORT =
  '<p class="in-short">The JSON data routes are under <code>/api/v1</code> and the citable series under <code>/v1</code>; <code>/api/v1</code> is never changed retroactively (<a href="#versioning">Versioning</a>). Every data route answers in the same envelope, with the block its state was read at (<a href="#common-envelope">Common envelope</a>). Every free GET route can be called from a browser, from any origin (<a href="#cors-cache-etag">CORS, cache, ETag</a>). <code>POST /mcp</code> gives AI assistants the same answers, every tool free (<a href="#mcp">MCP server</a>).</p>';

export function renderDocsPage(solana = false): string {
  const body = [
    '<h1>API docs</h1>',
    '<p>pegproof reconstructs, from the chain logs, the issuance ledger of the tokenized Robinhood tokens and publishes what it found — including its limits. This page is the contract: what each field means and what it does not promise.</p>',
    IN_SHORT,
    versioningAndErrorsSection(),
    envelopeSection(),
    kindSection(),
    unitsSection(),
    coverageSection(),
    corsCacheEtagSection(),
    freeRoutesSection(solana),
    seriesSection(),
    addressSection(),
    comparisonSection(solana),
    dataRoutesSection(),
    mcpSection(solana),
    healthHonestySection(),
  ].join('\n');
  return renderLayout('pegproof — docs', body, { reading: true, contents: headingContents(body), current: '/docs' });
}
