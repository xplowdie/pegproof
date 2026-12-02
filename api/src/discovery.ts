/**
 * Machine-readable discovery, static and without D1: `/openapi.json` (OpenAPI 3.1), `/llms.txt`
 * (llmstxt.org) and `/methodology.md` (METHODOLOGY.md as is, the Markdown /llms.txt links to).
 * Everything is free while payments are off (payments.ts, the deployed state): no price, no 402, and
 * `/.well-known/x402` answers 404. With PAYMENTS "1" each /api/v1/ operation carries x402scan's
 * `x-payment-info` and its 402, and `/.well-known/x402` lists the paid resources (x402scan's fan-out
 * format, each answering 402 with the live terms), both with the payTo wallet's ownership proof.
 * Everything is derived from the paid route table, the price constants and the registry, so it
 * cannot drift from what the routes serve; test/discovery.test.ts checks that.
 */
import { solanaEnabled } from './sol-read.js';
import { Hono } from 'hono';
import type { Env } from './env.js';
import { paidRoutes } from './x402-gate.js';
import { EVENTS_PRICE, INCIDENTS_PRICE, SNAPSHOT_PRICE, TOKEN_PRICE } from './x402-prices.js';
import { REGISTRY } from './registry.gen.js';
import { otherIssuerNames } from './issuers.js';
import { METHODOLOGY_MD } from './methodology.gen.js';
import { stockIndex } from './stocks.js';
import { DEFAULT_ORIGIN } from './render/format.js';
import { SIDEBAR_ISSUERS } from './render/layout.js';
import { mcpServerCard, serverCard } from './mcp/card.js';
import { paymentsOn } from './payments.js';

const CACHE_CONTROL = 'public, max-age=3600';
export const CONTACT_EMAIL = 'hello@pegproof.com';
/** ERC-8004's Identity Registry on Base, as a registration file names it ({namespace}:{chainId}:{address});
 * the reference deployments share one CREATE2 address, and it has code on Base. */
export const AGENT_REGISTRY_BASE = 'eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';
/** pegproof's agent ids in that registry, added once register() has been called with this file's URL:
 * listed here, the file also proves the domain. 1158358: registered 2026-11-05 by the payTo wallet
 * (tx 0x07ab8103737cefc5fd7ca344ff7afe34d1acf35a620fcdba3046284015f71552). */
const AGENT_REGISTRATIONS: { agentId: number; agentRegistry: string }[] = [
  { agentId: 1158358, agentRegistry: AGENT_REGISTRY_BASE },
];
/** x402scan's ownership proof: the payTo wallet's personal_sign of DEFAULT_ORIGIN, exactly
 * `https://pegproof.com`. Re-sign it if PAY_TO_ADDRESS or the origin changes. */
const OWNERSHIP_PROOFS = [
  '0x4122aaf54dbf1b25dadbb8b845527a0194d22d24884a5aad0a4c13e191ef5315103f49babadfd830ca1d3528bcab28e253a8c2cff1d4913e5a4495224b895c0a1c',
];

/** Each paid route pattern with a request that reaches its 402 (NVDA, the snapshot's required
 * block) and its price. `notFound` is the 404 its handler can return; a route that cannot 404 has none. A pattern added to paidRoutes without an entry here fails the test. */
export const PAID_EXAMPLES: Record<string, { path: string; price: string; notFound?: string }> = {
  '/api/v1/token/:param': { path: '/api/v1/token/NVDA', price: TOKEN_PRICE, notFound: 'No tracked token has this ticker or address.' },
  '/api/v1/token/:param/events': { path: '/api/v1/token/NVDA/events', price: EVENTS_PRICE, notFound: 'No tracked token has this ticker or address, or it is a known impostor with no event ledger.' },
  '/api/v1/incidents': { path: '/api/v1/incidents', price: INCIDENTS_PRICE },
  '/api/v1/snapshot/:param': { path: '/api/v1/snapshot/NVDA?block=64000000', price: SNAPSHOT_PRICE, notFound: 'No tracked token has this ticker or address, or it is a known impostor with no balance history.' },
};

// Only descriptions and query parameters are read: payTo is not needed to describe the routes.
const ROUTES = paidRoutes('0x0000000000000000000000000000000000000000');
const DESCRIPTIONS = Object.fromEntries(Object.entries(ROUTES).map(([pattern, r]) => [pattern, r.description ?? '']));

interface QueryParams { properties: Record<string, { description: string }>; required: string[] }

/** A paid route's query parameters as its Bazaar discovery extension declares them. */
function queryParamsOf(pattern: string): QueryParams {
  const ext = ROUTES[pattern]?.extensions as
    | { bazaar?: { schema?: { properties?: { input?: { properties?: { queryParams?: Partial<QueryParams> } } } } } }
    | undefined;
  const q = ext?.bazaar?.schema?.properties?.input?.properties?.queryParams;
  return { properties: q?.properties ?? {}, required: q?.required ?? [] };
}

const ERROR = { $ref: '#/components/schemas/Error' };
const errorResponse = (description: string) => ({ description, content: { 'application/json': { schema: ERROR } } });

/** OpenAPI 3.1 for the /api/v1/ routes and the address lookup, free while payments are off. With
 * payments on, an /api/v1/ operation carries `x-payment-info` (x402, a fixed USD price) and its 402;
 * the live terms (networks, asset, payTo, atomic amount) are in the 402's PAYMENT-REQUIRED header. */
export function openApi(payments = false, solana = false): Record<string, unknown> {
  const paths: Record<string, unknown> = {};
  for (const [pattern, e] of Object.entries(PAID_EXAMPLES)) {
    const q = queryParamsOf(pattern);
    const parameters = [
      ...(pattern.includes(':param')
        ? [{ name: 'param', in: 'path', required: true, description: 'A registry ticker (such as NVDA) or the token contract address (0x followed by 40 hex digits).', schema: { type: 'string' } }]
        : []),
      ...Object.entries(q.properties).map(([name, p]) => ({ name, in: 'query', required: q.required.includes(name), description: p.description, schema: { type: 'string' } })),
    ];
    paths[pattern.replace(':param', '{param}')] = {
      get: {
        operationId: pattern.replace(/^\/api\/v1\//, '').replace(/[/:]+/g, '_').replace(/_param/g, ''),
        summary: DESCRIPTIONS[pattern].split('. ')[0],
        description: DESCRIPTIONS[pattern],
        parameters,
        ...(payments ? { 'x-payment-info': { protocols: ['x402'], price: { mode: 'fixed', currency: 'USD', amount: e.price.replace(/^\$/, '') } } } : { security: [] }),
        responses: {
          '200': { description: 'The data, in pegproof\'s JSON envelope.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Envelope' } } } },
          '400': errorResponse('A malformed parameter.'),
          ...(payments ? { '402': { description: 'Payment required: the x402 v2 terms are in the PAYMENT-REQUIRED header (USDC on Base or Arbitrum One).' } } : {}),
          ...(e.notFound ? { '404': errorResponse(e.notFound) } : {}),
          '429': errorResponse(payments ? 'Too many paying requests from this client; see Retry-After.' : 'Too many requests from this client (100 a minute); see Retry-After.'),
        },
      },
    };
  }
  paths['/v1/address/{address}'] = {
    get: {
      operationId: 'address',
      summary: "Free: is this Robinhood Chain address a Robinhood stock token, a known look-alike, or unknown?",
      description: "Free, no payment. `status` is `official` (in the registry of Robinhood's Stock Tokens), `look-alike` (a catalogued copy, with what it imitates) or `unknown`; an address another issuer lists in its own contract list is `unknown` with `issuer_list`. See /docs#address-lookup.",
      parameters: [{ name: 'address', in: 'path', required: true, description: '0x followed by 40 hex digits, either case.', schema: { type: 'string' } }],
      // Public: x402scan probes every operation for a 402 unless `security: []` says it has none.
      security: [],
      responses: {
        '200': { description: 'The answer; every well-formed address gets a 200.', content: { 'application/json': { schema: { $ref: '#/components/schemas/AddressAnswer' } } } },
        '400': errorResponse('Not 0x followed by 40 hex digits.'),
      },
    },
  };
  if (solana) {
    paths['/v1/solana'] = {
      get: {
        operationId: 'solana',
        summary: "Free: who holds each power over xStocks' and Ondo's Token-2022 mints on Solana, and what those keys did",
        description: 'Free, no payment. One summary per issuer: every key that can mint, freeze, pause, move any holder\'s tokens (permanent delegate), set the multiplier, add a transfer hook or rename, on how many tokens, how it acts (signs directly, through a Squads multisig or a program), its uses in the last 24 hours grouped, changes, and whether the two RPC providers agree. All mints read every 10 minutes, keys every minute.',
        security: [],
        responses: { '200': { description: 'Both summaries.', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    };
    paths['/v1/solana/{mint}'] = {
      get: {
        operationId: 'solanaMint',
        summary: 'Free: one listed Solana mint: its powers, supply, the multiplier in force, its last uses and changes',
        description: 'Free, no payment. `mint` is the base58 address of an xStocks or Ondo token on Solana. `underlying` and `page` name the stock it tracks and its page on pegproof, null for a token with no stock page.',
        parameters: [{ name: 'mint', in: 'path', required: true, description: 'Base58, 32 to 44 characters.', schema: { type: 'string' } }],
        security: [],
        responses: { '200': { description: 'The mint.', content: { 'application/json': { schema: { type: 'object' } } } }, '400': errorResponse('Not a Solana address.'), '404': errorResponse('Not on the lists pegproof reads on Solana.') },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'pegproof API',
      version: '1',
      description: payments
        ? `On-chain checks of Robinhood's ${REGISTRY.length} Stock Tokens on Robinhood Chain (chain id 4663). Paid routes use x402 (USDC on Base or Arbitrum One, no account, no key); on-chain observations, not financial advice. Full documentation: ${DEFAULT_ORIGIN}/docs`
        : `On-chain checks of Robinhood's ${REGISTRY.length} Stock Tokens on Robinhood Chain (chain id 4663). Every route is free: no account, no key, 100 requests a minute per client. On-chain observations, not financial advice. Full documentation: ${DEFAULT_ORIGIN}/docs`,
      // x402scan shows it on the listing and uses it to verify ownership.
      contact: { email: CONTACT_EMAIL },
    },
    servers: [{ url: DEFAULT_ORIGIN }],
    externalDocs: { url: `${DEFAULT_ORIGIN}/docs` },
    'x-discovery': { ownershipProofs: OWNERSHIP_PROOFS },
    paths,
    components: {
      schemas: {
        Error: { type: 'object', required: ['error'], properties: { error: { type: 'string' } } },
        Envelope: {
          type: 'object',
          required: ['data', 'state_as_of_block', 'state_as_of_time', 'ledger_as_of_block', 'ledger_coverage', 'market_state', 'flags'],
          properties: {
            data: { description: 'The route\'s payload; /docs describes each.' },
            state_as_of_block: { type: ['integer', 'null'], description: 'Block of the balance figures; null when not measured yet.' },
            state_as_of_time: { type: ['string', 'null'], description: 'Time of that block (ISO 8601).' },
            ledger_as_of_block: { type: 'integer', description: 'How far the event ledger has been ingested.' },
            ledger_coverage: {
              type: 'object',
              properties: { h24: { enum: ['complete', 'partial', 'gap'] }, d7: { enum: ['complete', 'partial', 'gap'] } },
            },
            market_state: { enum: ['open', 'closed', 'holiday'] },
            flags: { type: 'array', items: { type: 'string' } },
          },
        },
        AddressAnswer: {
          type: 'object',
          required: ['address', 'chain_id', 'status', 'registry_as_of', 'robinhood_list_checked', 'source'],
          properties: {
            address: { type: 'string', description: 'Checksummed.' },
            chain_id: { const: 4663 },
            status: { enum: ['official', 'look-alike', 'unknown'] },
            catalogued: { type: 'boolean' },
            ticker: { type: ['string', 'null'] },
            name: { type: ['string', 'null'] },
            imitates: { type: 'object', properties: { ticker: { type: 'string' }, address: { type: 'string' }, issuer: { type: 'string' } } },
            issuer_list: { type: 'object', properties: { issuer: { type: 'string' }, ticker: { type: 'string' }, name: { type: 'string' }, source: { type: 'string' }, as_of: { type: 'string' } } },
            registry_as_of: { type: 'string' },
            robinhood_list_checked: { type: ['object', 'null'] },
            source: { type: 'string' },
            page: { type: 'string' },
            note: { type: 'string' },
          },
        },
      },
    },
  };
}

export function wellKnownX402(): { version: 1; resources: string[]; ownershipProofs: string[] } {
  return {
    version: 1,
    resources: Object.values(PAID_EXAMPLES).map((e) => `${DEFAULT_ORIGIN}${e.path}`),
    ownershipProofs: OWNERSHIP_PROOFS,
  };
}

/** Written for free only (payments.ts): turning payments on means writing the prices back here. */
export function llmsTxt(solana = false): string {
  const o = DEFAULT_ORIGIN;
  const api = Object.entries(PAID_EXAMPLES)
    .map(([pattern, e]) => `- [${pattern.replace(':param', '{ticker|address}')}](${o}${e.path}): ${DESCRIPTIONS[pattern]}`)
    .join('\n');
  return `# pegproof

> Independent on-chain checks of tokenized stocks, compared across five issuers: Robinhood, Coinbase, Ondo, xStocks and bStocks. Five checks per token and per issuer (Supply, Minters, Multiplier, Token list, Issuer actions), each shown as adds up, exception with its transactions, open question, or not checked yet. Robinhood's ${REGISTRY.length} Stock Tokens on Robinhood Chain (chain id 4663) are checked in full: each token's supply reconciled against its full mint and burn history, its multiplier compared with Robinhood's published list, and contracts that copy a token's ticker or name catalogued as look-alikes. Everything is free: the pages, the lookups, the JSON API and the MCP server, with no account and no key.

Every figure is read from the chain and can be re-checked: each token page has a verify.sh that compares pegproof's numbers with a fresh read from any Robinhood Chain node. pegproof is neither an issuer nor an exchange, and nothing here is financial advice. Token tickers and names come from Robinhood's published list; tokens of other issuers (${otherIssuerNames()}, today) are recognised from each issuer's own list but not reconciled.

## Docs

- [API documentation](${o}/docs): every route, response fields, caching, the rate limit
- [OpenAPI](${o}/openapi.json): the JSON routes and the address lookup, OpenAPI 3.1
- [Methodology](${o}/methodology.md): how every figure is computed, checked and flagged (Markdown)
- [Status](${o}/status): how the collector has run, tick by tick
- [What's new](${o}/changes): dated changes, newest first; RSS at ${o}/changes.xml

## The comparison

- [Home](${o}/): one stock across the five issuers and the five issuers side by side
- [Robinhood](${o}/robinhood): Robinhood's ${REGISTRY.length} Stock Tokens, their supply checks, value estimate and look-alikes
- [Coinbase](${o}/coinbase): Coinbase's stock tokens on Base and what pegproof checks on them
- [Ondo](${o}/ondo): Ondo's checks and the facts read from its contracts and published list
- [xStocks](${o}/xstocks): xStocks' checks and the facts read from its contracts and published list
- [bStocks](${o}/bstocks): bStocks' checks and what is known without a published address list
- [Issuers, JSON](${o}/v1/issuers): the five issuers with their checks, value and sources
- [One stock, JSON](${o}/v1/stock/TSLA): every tokenized version of one stock, with its checks
- [Address across issuers](${o}/v1/lookup/0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec): every issuer's published list that includes an address, per chain
${solana ? `- [Solana, JSON](${o}/v1/solana): who holds each power over xStocks' and Ondo's Token-2022 mints on Solana, and what those keys did in the last 24 hours\n- [One Solana mint, JSON](${o}/v1/solana/XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp): its powers, supply, multiplier in force, uses and changes, and the stock it tracks\n- [A stock's Solana tokens](${o}/t/TSLA#on-solana): on each stock's page, and as solana in /v1/stock/{ticker}\n` : ''}
## Free data

- [Registry](${o}/registry.json): the ${REGISTRY.length} tokens with ticker, name, address, decimals and sources (CC-BY-4.0)
- [Address lookup](${o}/v1/address/0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec): one address in, \`official\`, \`look-alike\` or \`unknown\` out, with what a look-alike imitates
- [All tokens, CSV](${o}/tokens.csv): supply, shares and value estimate per token
- [Series manifest](${o}/v1/series): every token's state and full-history check

## JSON API (free)

${api}

## MCP server

- [MCP endpoint](${o}/mcp): Streamable HTTP, every tool free: check_address, list_address_issuers (every issuer list that includes an address, Coinbase's on Base included), find_token${solana ? ' (Solana tokens included)' : ''}, ${solana ? "get_solana_powers and get_solana_token (who can mint, freeze, pause or move xStocks' and Ondo's tokens on Solana, and what those keys did), " : ''}and the JSON API above as get_token_summary, list_token_events, list_incidents and get_token_snapshot
- [MCP server guide](${o}/docs/mcp): adding it to Claude or another assistant, example requests, limits
- [Server card](${o}/.well-known/mcp.json): the endpoint and tools as JSON
- [Server Card (SEP-2127)](${o}/mcp/server-card): the server's identity and endpoint

## Optional

- [Weekly reports](${o}/reports): what changed each week, with corrections
- [AI Catalog](${o}/.well-known/ai-catalog.json): the MCP server and the API, for agent discovery
`;
}

/** ERC-8004's registration file (the registry's agentURI points to it), served at
 * /.well-known/agent-registration.json: what agents discovering services through the identity
 * registry read. With payments on, the price range is derived from the route table. */
export function agentRegistration(payments = false) {
  const prices = Object.values(PAID_EXAMPLES).map((e) => Number(e.price.replace(/^\$/, '')));
  const api = payments
    ? `Paid JSON API via x402 for Robinhood's tokens (USDC on Base or Arbitrum One, $${Math.min(...prices)}-$${Math.max(...prices)} per call)`
    : "A free JSON API and MCP server for Robinhood's tokens";
  return {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'pegproof',
    description: `Independent on-chain checks of tokenized stocks. Robinhood's ${REGISTRY.length} Stock Tokens on Robinhood Chain (chain id 4663): supply reconciled against the full mint and burn history, multipliers against Robinhood's list, look-alike contracts. Coinbase's tokenized stocks on Base (B20): supply against every mint and burn, the mint path, allowances, roles and multiplier announcements, every 10 minutes at ${DEFAULT_ORIGIN}/coinbase. ${api}; free address lookups across Robinhood's, Coinbase's, Ondo's and xStocks' published lists. On-chain observations, not financial advice.`,
    image: `${DEFAULT_ORIGIN}/icon-256.png`,
    services: [
      { name: 'web', endpoint: `${DEFAULT_ORIGIN}/` },
      { name: 'OpenAPI', endpoint: `${DEFAULT_ORIGIN}/openapi.json`, version: '3.1.0' },
      { name: 'email', endpoint: CONTACT_EMAIL },
      { name: 'MCP', endpoint: `${DEFAULT_ORIGIN}/mcp`, version: '2025-11-25' },
    ],
    x402Support: payments,
    active: true,
    registrations: AGENT_REGISTRATIONS,
  };
}

/** The Server Card extension's CORS (docs/discovery.md); Access-Control-Allow-Origin comes from etag.ts. */
const SERVER_CARD_CORS = {
  'Access-Control-Allow-Methods': 'GET',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
};

/** An AI Catalog (Agent-Card/ai-catalog, specVersion 1.0), served at /.well-known/ai-catalog.json and at
 * ARD's newer /.well-known/ard.json: what this domain offers agents, each entry pointing to the document
 * that describes it. ARD wants a displayName on every entry, and representativeQueries where it helps. */
export function aiCatalog(payments = false) {
  return {
    specVersion: '1.0',
    host: { displayName: 'pegproof', identifier: 'pegproof.com', documentationUrl: `${DEFAULT_ORIGIN}/docs` },
    entries: [
      {
        identifier: 'urn:air:pegproof.com:mcp:pegproof',
        displayName: 'pegproof MCP server',
        type: 'application/mcp-server-card+json',
        url: `${DEFAULT_ORIGIN}/mcp/server-card`,
        description: payments
          ? `Tokenized stocks on Robinhood Chain and Base: free address lookups across Robinhood's, Coinbase's, Ondo's and xStocks' lists, and a token search; Robinhood's supply, events and incidents paid with x402.`
          : `Tokenized stocks on Robinhood Chain and Base, every tool free: address lookups across Robinhood's, Coinbase's, Ondo's and xStocks' lists, a token search, and Robinhood's supply, events and incidents.`,
        tags: ['robinhood-chain', 'base', 'coinbase', 'stock-tokens', ...(payments ? ['x402'] : [])],
        representativeQueries: [
          'is this Robinhood Chain address a Robinhood Stock Token, a look-alike or unknown',
          "is this Base address one of Coinbase's tokenized stocks",
          'find the contract address of the NVDA stock token on Robinhood Chain',
          "does the TSLA token's supply match its full mint and burn history",
        ],
      },
      {
        identifier: 'urn:air:pegproof.com:api:pegproof',
        displayName: 'pegproof API',
        type: 'application/vnd.oai.openapi+json',
        url: `${DEFAULT_ORIGIN}/openapi.json`,
        description: payments ? 'The paid JSON routes (x402, USDC on Base or Arbitrum One) and the free address lookup, as OpenAPI 3.1.' : 'The JSON routes and the address lookup, all free, as OpenAPI 3.1.',
        tags: ['robinhood-chain', 'stock-tokens', ...(payments ? ['x402'] : [])],
      },
    ],
  };
}

/** Glama's domain claim for the connector it lists (com.pegproof/pegproof): a Glama account with this
 * address can claim the listing. */
const GLAMA_CLAIM = { $schema: 'https://glama.ai/mcp/schemas/connector.json', maintainers: [{ email: CONTACT_EMAIL }] };

/** The site's pages, /compare and one /t/ page per stock, for search and AI crawlers. */
export function sitemapXml(): string {
  // The issuer pages and their sub-pages, as the menu lists them: a page added there is in the sitemap too.
  const issuers = SIDEBAR_ISSUERS.flatMap((i) => [i.href, ...(i.sub ?? []).map((s) => s.href)]);
  // Every stock's page is /t/{key}: the registry tickers first, then the stocks Robinhood does not list.
  const tickers = new Set(REGISTRY.map((e) => e.ticker));
  const stocks = [...stockIndex().keys()].filter((k) => k !== '' && !tickers.has(k)).map((k) => `/t/${encodeURIComponent(k)}`);
  const paths = ['/', ...issuers, '/compare', '/status', '/docs', '/docs/mcp', '/methodology', '/reports', '/changes', '/privacy', ...REGISTRY.map((e) => `/t/${encodeURIComponent(e.ticker)}`), ...stocks];
  const urls = paths.map((p) => `  <url><loc>${DEFAULT_ORIGIN}${p}</loc></url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** RFC 9116. Expires is a fixed date: renew it before then (the test fails once it has passed). */
export const SECURITY_TXT = `Contact: mailto:${CONTACT_EMAIL}
Expires: 2027-11-01T00:00:00.000Z
Preferred-Languages: en
Canonical: ${DEFAULT_ORIGIN}/.well-known/security.txt
`;

export const discoveryApp = new Hono<{ Bindings: Env }>();

discoveryApp.get('/openapi.json', (c) => c.json(openApi(paymentsOn(c.env), solanaEnabled(c.env)), 200, { 'Cache-Control': CACHE_CONTROL }));
discoveryApp.get('/.well-known/agent-registration.json', (c) => c.json(agentRegistration(paymentsOn(c.env)), 200, { 'Cache-Control': CACHE_CONTROL }));
/** x402scan's descriptor while payments are on; off, nothing is for sale. */
const x402Descriptor = (c: { env: Env; json: (b: unknown, s: 200 | 404, h?: Record<string, string>) => Response }) =>
  paymentsOn(c.env) ? c.json(wellKnownX402(), 200, { 'Cache-Control': CACHE_CONTROL }) : c.json({ error: 'pegproof takes no payments: every route is free.' }, 404);
discoveryApp.get('/.well-known/x402', (c) => x402Descriptor(c));
// The name some crawlers guess for the same descriptor.
discoveryApp.get('/.well-known/x402.json', (c) => x402Descriptor(c));
discoveryApp.get('/.well-known/mcp.json', (c) => c.json(mcpServerCard(paymentsOn(c.env), solanaEnabled(c.env)), 200, { 'Cache-Control': CACHE_CONTROL }));
// SEP-2127's Server Card, with its media type and the CORS the extension asks for; the
// .well-known path is the one some crawlers guess for it.
for (const path of ['/mcp/server-card', '/.well-known/mcp/server-card.json']) {
  discoveryApp.get(path, (c) =>
    c.body(JSON.stringify(serverCard()), 200, { 'Content-Type': 'application/mcp-server-card+json', 'Cache-Control': CACHE_CONTROL, ...SERVER_CARD_CORS })
  );
  discoveryApp.options(path, () => new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Max-Age': '86400', ...SERVER_CARD_CORS } }));
}
discoveryApp.get('/.well-known/ai-catalog.json', (c) =>
  c.body(JSON.stringify(aiCatalog(paymentsOn(c.env))), 200, { 'Content-Type': 'application/ai-catalog+json', 'Cache-Control': CACHE_CONTROL })
);
discoveryApp.get('/.well-known/ard.json', (c) => c.json(aiCatalog(paymentsOn(c.env)), 200, { 'Cache-Control': CACHE_CONTROL }));
discoveryApp.get('/.well-known/glama.json', (c) => c.json(GLAMA_CLAIM, 200, { 'Cache-Control': CACHE_CONTROL }));
discoveryApp.get('/.well-known/mcp-registry-auth', (c) =>
  c.env.MCP_REGISTRY_AUTH ? c.body(c.env.MCP_REGISTRY_AUTH, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }) : c.notFound()
);
discoveryApp.get('/sitemap.xml', (c) => c.body(sitemapXml(), 200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': CACHE_CONTROL }));
discoveryApp.get('/.well-known/security.txt', (c) => c.body(SECURITY_TXT, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': CACHE_CONTROL }));
discoveryApp.get('/llms.txt', (c) => c.body(llmsTxt(solanaEnabled(c.env)), 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': CACHE_CONTROL }));
discoveryApp.get('/methodology.md', (c) =>
  c.body(METHODOLOGY_MD, 200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': CACHE_CONTROL })
);
