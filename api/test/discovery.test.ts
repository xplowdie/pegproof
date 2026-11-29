import { describe, it, expect, beforeEach } from 'vitest';
import { recoverMessageAddress } from 'viem';
import { env as rawEnv } from 'cloudflare:test';
import { budgetDb, applySchema } from './helpers/d1-budget.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { __resetX402ForTest, paidRoutes } from '../src/x402-gate.js';
import app from '../src/index.js';
import { stockIndex } from '../src/stocks.js';
import { AGENT_REGISTRY_BASE, CONTACT_EMAIL, PAID_EXAMPLES, agentRegistration, aiCatalog, llmsTxt, openApi, wellKnownX402 } from '../src/discovery.js';
import { EVENTS_PRICE, INCIDENTS_PRICE, SNAPSHOT_PRICE, TOKEN_PRICE } from '../src/x402-prices.js';
import { REGISTRY, OTHER_ISSUER_TOKENS } from '../src/registry.gen.js';
import { joinNames, otherIssuerNames } from '../src/issuers.js';
import { METHODOLOGY_MD } from '../src/methodology.gen.js';
import { MCP_PROTOCOL_VERSIONS, MCP_SERVER_VERSION } from '../src/mcp/protocol.js';
import { SERVER_CARD_SCHEMA, mcpServerCard, serverCard } from '../src/mcp/card.js';
import serverJson from '../mcp/server.json' with { type: 'json' };

// Discovery for agents and indexers: x402scan reads /.well-known/x402 and probes each resource for
// its 402; language models read /llms.txt and the Markdown it links to. All static, no D1.

// The x402 formats are checked with payments on (payments.ts; vitest pins PAYMENTS '1'); the deployed
// free state is test/free-mode.test.ts's.
const env = { ...rawEnv, PAY_TO_ADDRESS: '0x000000000000000000000000000000000000dead', PUBLIC_LIMITER: undefined, PAYMENTS: '1' };

async function get(path: string, e: typeof env = env): Promise<Response> {
  await caches.default.delete(`https://x${path}`);
  return app.fetch(new Request(`https://x${path}`), e);
}

describe('GET /.well-known/x402', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    __resetX402ForTest();
    await applySchema(env.DB);
  });

  it('is x402scan\'s fan-out format: version 1 and absolute https://pegproof.com resources, with the free-route headers and no D1', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/.well-known/x402', { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('ETag')).toBeTruthy();
    const body = await res.json<{ version: number; resources: string[] }>();
    expect(body).toEqual(wellKnownX402());
    expect(Object.keys(body)).toEqual(['version', 'resources', 'ownershipProofs']);
    expect(body.version).toBe(1);
    for (const r of body.resources) expect(r).toMatch(/^https:\/\/pegproof\.com\/api\/v1\//);
    expect(counts.statements).toBe(0);
  });

  it('lists one resource per paid route, and nothing else', () => {
    expect(Object.keys(PAID_EXAMPLES).sort()).toEqual(Object.keys(paidRoutes('0x000000000000000000000000000000000000dead')).sort());
    expect(wellKnownX402().resources).toHaveLength(Object.keys(PAID_EXAMPLES).length);
  });

  it('every resource answers 402 with the live terms when probed without payment, as x402scan expects', async () => {
    for (const r of wellKnownX402().resources) {
      const path = r.replace('https://pegproof.com', '');
      const res = await get(path);
      expect(res.status, path).toBe(402);
      expect(res.headers.get('PAYMENT-REQUIRED'), path).toBeTruthy();
    }
  });
});

describe('GET /llms.txt', () => {
  beforeEach(() => __resetGuardianForTest());

  it('follows llmstxt.org: an H1, a blockquote summary, then H2 link lists ending with Optional', async () => {
    const res = await get('/llms.txt');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    const text = await res.text();
    expect(text).toBe(llmsTxt());
    const lines = text.split('\n');
    expect(lines[0]).toBe('# pegproof');
    expect(lines[2]).toMatch(/^> /);
    const h2 = lines.filter((l) => l.startsWith('## '));
    expect(h2).toEqual(['## Docs', '## The comparison', '## Free data', '## JSON API (free)', '## MCP server', '## Optional']);
    expect(lines.filter((l) => l.startsWith('# '))).toHaveLength(1);
    // Every list item under an H2 is a [name](url) link, on pegproof.com.
    for (const l of lines.filter((x) => x.startsWith('- '))) expect(l).toMatch(/^- \[[^\]]+\]\(https:\/\/pegproof\.com\/[^)]*\)(: .+)?$/);
  });

  it('states the registry size, each JSON route without a price (everything is free), and links the Markdown methodology', () => {
    const text = llmsTxt();
    expect(text).toContain(`Robinhood's ${REGISTRY.length} Stock Tokens`);
    for (const [pattern, price] of [
      ['/api/v1/token/{ticker|address}', TOKEN_PRICE],
      ['/api/v1/token/{ticker|address}/events', EVENTS_PRICE],
      ['/api/v1/incidents', INCIDENTS_PRICE],
      ['/api/v1/snapshot/{ticker|address}', SNAPSHOT_PRICE],
    ]) {
      const line = text.split('\n').find((l) => l.startsWith(`- [${pattern}](https://pegproof.com/`));
      expect(line, pattern).toBeTruthy();
      expect(line, pattern).not.toContain(price);
      expect(line, pattern).not.toContain('per call');
    }
    expect(text).toContain('(https://pegproof.com/methodology.md)');
    expect(text).toContain('(https://pegproof.com/openapi.json)');
  });

  it('uses the pages\' words: "official" only as the status value in code, no verdict vocabulary', () => {
    const prose = llmsTxt().replace(/`[^`]*`/g, ' ');
    expect(prose).not.toMatch(/suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit/i);
  });
});

describe('GET /methodology.md', () => {
  it('is METHODOLOGY.md as is, served as Markdown', async () => {
    __resetGuardianForTest();
    const res = await get('/methodology.md');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(await res.text()).toBe(METHODOLOGY_MD);
  });
});

describe('/docs lists the discovery routes with their real Cache-Control', () => {
  it('one row each, 3600s, matching the responses', async () => {
    __resetGuardianForTest();
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    for (const path of ['/methodology.md', '/llms.txt', '/openapi.json', '/.well-known/mcp.json', '/mcp/server-card', '/.well-known/ai-catalog.json']) {
      const row = html.match(new RegExp(`<code>GET ${path.replace(/\./g, '\\.')}</code></td><td>(\\d+)s`));
      expect(row, path).toBeTruthy();
      expect((await get(path)).headers.get('Cache-Control'), path).toBe(`public, max-age=${row![1]}`);
    }
  });
});

describe('GET /openapi.json', () => {
  beforeEach(() => __resetGuardianForTest());

  it('is OpenAPI 3.1 on https://pegproof.com, served with the free-route headers and no D1', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/openapi.json', { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const body = await res.json<Record<string, any>>();
    expect(body).toEqual(openApi(true));
    expect(body.openapi).toBe('3.1.0');
    expect(body.info.title).toBe('pegproof API');
    expect(body.info.version).toBe('1');
    expect(body.servers).toEqual([{ url: 'https://pegproof.com' }]);
    expect(counts.statements).toBe(0);
  });

  it('with payments on, every paid route is an operation with x402scan\'s x-payment-info at its price, a 402, and the Bazaar query parameters', () => {
    const spec = openApi(true) as Record<string, any>;
    const prices: Record<string, string> = {
      '/api/v1/token/:param': TOKEN_PRICE, '/api/v1/token/:param/events': EVENTS_PRICE,
      '/api/v1/incidents': INCIDENTS_PRICE, '/api/v1/snapshot/:param': SNAPSHOT_PRICE,
    };
    const routes = paidRoutes('0x000000000000000000000000000000000000dead');
    expect(Object.keys(prices).sort()).toEqual(Object.keys(routes).sort());
    for (const [pattern, price] of Object.entries(prices)) {
      const op = spec.paths[pattern.replace(':param', '{param}')]?.get;
      expect(op, pattern).toBeTruthy();
      expect(op['x-payment-info'], pattern).toEqual({ protocols: ['x402'], price: { mode: 'fixed', currency: 'USD', amount: price.slice(1) } });
      expect(Object.keys(op.responses), pattern).toContain('402');
      expect(op.description, pattern).toBe(routes[pattern].description);
      const bazaar = (routes[pattern].extensions as any).bazaar.schema.properties.input.properties.queryParams;
      const query = op.parameters.filter((p: any) => p.in === 'query');
      expect(query.map((p: any) => p.name).sort(), pattern).toEqual(Object.keys(bazaar.properties).sort());
      for (const p of query) expect(p.required, `${pattern} ${p.name}`).toBe(bazaar.required.includes(p.name));
      expect(op.parameters.some((p: any) => p.in === 'path'), pattern).toBe(pattern.includes(':param'));
    }
    const ids = Object.values(spec.paths).map((p: any) => p.get.operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('documents a 404 only where the handler can return one, and says what it means', async () => {
    const spec = openApi() as Record<string, any>;
    const responses = (path: string) => spec.paths[path].get.responses;
    expect(responses('/api/v1/incidents')['404']).toBeUndefined();
    for (const path of ['/api/v1/token/{param}', '/api/v1/token/{param}/events', '/api/v1/snapshot/{param}']) {
      expect(responses(path)['404'].description, path).toMatch(/ticker or address/);
    }
    expect(responses('/api/v1/token/{param}/events')['404'].description).toMatch(/impostor/);
    expect(responses('/api/v1/snapshot/{param}')['404'].description).toMatch(/impostor/);
    expect(responses('/api/v1/token/{param}')['404'].description).not.toMatch(/impostor/);
    // The documented 404 is real: an unknown ticker gets it on each token route.
    const { tokenRoute, eventsRoute, snapshotRoute } = await import('../src/paid-routes.js');
    const u = new URL('https://x/?block=1');
    expect((await tokenRoute(env, 'NOPE')).status).toBe(404);
    expect((await eventsRoute(env, 'NOPE', u)).status).toBe(404);
    expect((await snapshotRoute(env, 'NOPE', u)).status).toBe(404);
  });

  it('carries the payTo wallet\'s ownership proof, signed over the origin, in both discovery documents', async () => {
    // The payTo every 402 names, on Base and Arbitrum One alike; x402scan recovers the signer of
    // the origin string and marks the listing verified when it is this address.
    const PAY_TO = '0x1873366fb50c2e26eea2A02440e5D2AF643DBFE4';
    const proofs = (openApi() as Record<string, any>)['x-discovery'].ownershipProofs;
    expect(proofs).toHaveLength(1);
    expect(await recoverMessageAddress({ message: 'https://pegproof.com', signature: proofs[0] })).toBe(PAY_TO);
    expect(wellKnownX402().ownershipProofs).toEqual(proofs);
  });

  it('names the project\'s public contact address, the one x402scan verifies ownership with', () => {
    const spec = openApi() as Record<string, any>;
    expect(spec.info.contact).toEqual({ email: 'hello@pegproof.com' });
    expect(CONTACT_EMAIL).toBe('hello@pegproof.com');
  });

  it('the free address lookup is described without x-payment-info, and the prose keeps the pages\' words', () => {
    const spec = openApi() as Record<string, any>;
    const op = spec.paths['/v1/address/{address}'].get;
    expect(op['x-payment-info']).toBeUndefined();
    // x402scan probes every operation for a 402 unless `security: []` declares it public.
    expect(op.security).toEqual([]);
    for (const [path, item] of Object.entries(spec.paths) as [string, any][]) {
      if (item.get['x-payment-info']) expect(item.get.security, path).toBeUndefined();
    }
    expect(spec.components.schemas.AddressAnswer.properties.status.enum).toEqual(['official', 'look-alike', 'unknown']);
    const prose = [spec.info.description, ...Object.values(spec.paths).map((p: any) => `${p.get.summary} ${p.get.description}`)]
      .join(' ')
      .replace(/`[^`]*`/g, ' ');
    expect(prose).not.toMatch(/suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit/i);
  });
});

describe('naming the other issuers', () => {
  it('joins one, two and three names naturally', () => {
    expect(joinNames(['A'])).toBe('A');
    expect(joinNames(['A', 'B'])).toBe('A and B');
    expect(joinNames(['A', 'B', 'C'])).toBe('A, B and C');
  });

  it('lists each distinct issuer_name once, sorted', () => {
    const t = (issuer_name: string) => ({ issuer_name });
    expect(otherIssuerNames([t('Zed'), t('Ace'), t('Zed'), t('Mid')])).toBe('Ace, Mid and Zed');
  });

  it('llms.txt names the compiled issuer, so a new list file is named without an edit', () => {
    const name = OTHER_ISSUER_TOKENS[0].issuer_name;
    expect(otherIssuerNames()).toContain(name);
    expect(llmsTxt()).toContain(`(${otherIssuerNames()}, today)`);
  });
});

// ERC-8004 (Trustless Agents): the registration file an on-chain agent identity points to, so agents
// that discover services through the identity registry find pegproof. Served on pegproof.com, which
// also proves the domain (the file at /.well-known/agent-registration.json lists the registration).
describe('ERC-8004 agent registration file', () => {
  it('is served at /.well-known/agent-registration.json with the fields the EIP names', async () => {
    const res = await get('/.well-known/agent-registration.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    const body = (await res.json()) as any;
    expect(body).toEqual(agentRegistration(true));
    expect(body.type).toBe('https://eips.ethereum.org/EIPS/eip-8004#registration-v1');
    expect(body.name).toBe('pegproof');
    expect(body.description).toMatch(/x402/);
    expect(body.image).toBe('https://pegproof.com/icon-256.png');
    expect(body.services).toEqual([
      { name: 'web', endpoint: 'https://pegproof.com/' },
      { name: 'OpenAPI', endpoint: 'https://pegproof.com/openapi.json', version: '3.1.0' },
      { name: 'email', endpoint: 'hello@pegproof.com' },
      { name: 'MCP', endpoint: 'https://pegproof.com/mcp', version: '2025-11-25' },
    ]);
    expect([body.x402Support, body.active]).toEqual([true, true]);
    expect(Array.isArray(body.registrations)).toBe(true);
    for (const r of body.registrations) {
      expect(Number.isSafeInteger(r.agentId)).toBe(true);
      expect(r.agentRegistry).toBe(AGENT_REGISTRY_BASE);
    }
  });

  it('lists pegproof\'s agent id on Base (register() of 2026-11-05, tx 0x07ab81…1552, owner = payTo)', async () => {
    const body = (await (await get('/.well-known/agent-registration.json')).json()) as any;
    expect(body.registrations).toEqual([{ agentId: 1158358, agentRegistry: AGENT_REGISTRY_BASE }]);
  });

  it('names the identity registry on Base by its CAIP-style id', () => {
    expect(AGENT_REGISTRY_BASE).toBe('eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432');
  });
});

// Directories show a paid route by its description, and several cut the name they derive from it at
// 120 characters, so the first sentence has to stand alone and say when an agent should call it.
describe('paid route descriptions', () => {
  const routes = Object.entries(paidRoutes('0x0000000000000000000000000000000000000001'));

  it('open with a sentence of at most 120 characters', () => {
    for (const [pattern, r] of routes) {
      const first = (r.description ?? '').split(/(?<=[.:])\s/)[0]!;
      expect(first.length, pattern).toBeLessThanOrEqual(120);
    }
  });

  it('keep the not-financial-advice line', () => {
    for (const [pattern, r] of routes) expect(r.description, pattern).toMatch(/not financial advice\.$/);
  });
});

// Files crawlers and directories ask for: a sitemap for search and AI crawlers, the x402 descriptor under the name some crawlers guess, a security.txt, and an
// answer for the methods the address lookup does not serve that is not a 404.
describe('files crawlers ask for', () => {
  beforeEach(() => __resetGuardianForTest());

  it('/sitemap.xml lists the pages, /compare, the issuer pages and one /t/ page per stock', async () => {
    const res = await get('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
    const xml = await res.text();
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    const pages = ['/', '/robinhood', '/robinhood/tokens', '/robinhood/blocked', '/coinbase', '/ondo', '/xstocks', '/bstocks', '/compare', '/status', '/docs', '/docs/mcp', '/methodology', '/reports', '/changes', '/privacy'];
    for (const p of pages) expect(locs).toContain(`https://pegproof.com${p}`);
    expect(locs).not.toContain('https://pegproof.com/b20');
    for (const e of REGISTRY) expect(locs).toContain(`https://pegproof.com/t/${encodeURIComponent(e.ticker)}`);
    const tickers = new Set(REGISTRY.map((e) => e.ticker));
    const others = [...stockIndex().keys()].filter((k) => !tickers.has(k));
    expect(others.length).toBeGreaterThan(1000);
    for (const k of others) expect(locs).toContain(`https://pegproof.com/t/${encodeURIComponent(k)}`);
    expect(locs.some((l) => l!.includes('/stock/'))).toBe(false);
    expect(locs).not.toContain('https://pegproof.com/t/');
    expect(new Set(locs).size).toBe(locs.length);
    expect(locs.length).toBe(pages.length + REGISTRY.length + others.length);
  });

  it('/.well-known/x402.json is the same descriptor as /.well-known/x402', async () => {
    const res = await get('/.well-known/x402.json');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(wellKnownX402());
  });

  it('/.well-known/security.txt names the contact and a future expiry', async () => {
    const res = await get('/.well-known/security.txt');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    const text = await res.text();
    expect(text).toContain(`Contact: mailto:${CONTACT_EMAIL}`);
    expect(text).toContain('Canonical: https://pegproof.com/.well-known/security.txt');
    const expires = /^Expires: (.+)$/m.exec(text)?.[1];
    expect(Date.parse(expires!)).toBeGreaterThan(Date.now());
  });

  it('the address lookup answers a preflight with 204 and other methods with 405, not 404', async () => {
    const url = 'https://x/v1/address/0x08E91b659a545Bfb52F1a5e588Bf6Dc2FA85DE7A';
    const pre = await app.fetch(new Request(url, { method: 'OPTIONS' }), env);
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(pre.headers.get('Access-Control-Allow-Methods')).toBe('GET');
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await app.fetch(new Request(url, { method }), env);
      expect(res.status, method).toBe(405);
      expect(res.headers.get('Allow'), method).toBe('GET');
    }
  });
});

// The MCP server's own discovery: a server card at /.well-known/mcp.json, the official registry's
// server.json (the same facts), the registry's HTTP domain proof, and the links from llms.txt and /docs.
describe('MCP discovery', () => {
  beforeEach(() => __resetGuardianForTest());

  it('/.well-known/mcp.json names the endpoint and the seven tools, with their prices while payments are on', async () => {
    const res = await get('/.well-known/mcp.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    const card = (await res.json()) as any;
    expect(card).toEqual(mcpServerCard(true));
    expect(card).toMatchObject({ name: 'com.pegproof/pegproof', title: 'pegproof', version: MCP_SERVER_VERSION, websiteUrl: 'https://pegproof.com' });
    expect(card.remotes).toEqual([{ type: 'streamable-http', url: 'https://pegproof.com/mcp' }]);
    expect(card.tools).toEqual([
      { name: 'check_address', paid: false },
      { name: 'list_address_issuers', paid: false },
      { name: 'find_token', paid: false },
      { name: 'get_token_summary', paid: true, price: '$0.002' },
      { name: 'list_token_events', paid: true, price: '$0.005' },
      { name: 'list_incidents', paid: true, price: '$0.005' },
      { name: 'get_token_snapshot', paid: true, price: '$0.01' },
    ]);
    expect(card.description.length).toBeLessThanOrEqual(100);
    expect(card.description).not.toMatch(/suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i);
  });

  it("api/mcp/server.json is the card's registry fields", () => {
    const card = mcpServerCard();
    expect((serverJson as any).$schema).toMatch(/^https:\/\/static\.modelcontextprotocol\.io\/schemas\/.+\/server\.schema\.json$/);
    const { $schema: _schema, ...fields } = serverJson as any;
    expect(fields).toEqual({ name: card.name, description: card.description, version: card.version, websiteUrl: card.websiteUrl, remotes: card.remotes });
  });

  it('/.well-known/mcp-registry-auth is 404 unset and the configured proof when set', async () => {
    expect((await get('/.well-known/mcp-registry-auth')).status).toBe(404);
    const proof = 'v=MCPv1; k=ed25519; p=' + 'A'.repeat(43) + '=';
    const res = await get('/.well-known/mcp-registry-auth', { ...env, MCP_REGISTRY_AUTH: proof } as any);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe(proof);
  });

  // 2026-11-27: the registry read a rotated key's proof from the Worker's cache and refused the login.
  it('/.well-known/mcp-registry-auth is never cached: a rotated key shows at once', async () => {
    const proof = (c: string) => 'v=MCPv1; k=ed25519; p=' + c.repeat(43) + '=';
    const fetchProof = (p: string) => app.fetch(new Request('https://x/.well-known/mcp-registry-auth'), { ...env, MCP_REGISTRY_AUTH: p } as any);
    const first = await fetchProof(proof('B'));
    expect(first.headers.get('Cache-Control')).toBe('no-store');
    expect(await first.text()).toBe(proof('B'));
    expect(await (await fetchProof(proof('C'))).text()).toBe(proof('C'));
  });

  it('llms.txt describes the comparison and links its free JSON', () => {
    const t = llmsTxt();
    for (const path of ['/v1/issuers', '/v1/lookup/', '/v1/stock/TSLA', '/robinhood', '/coinbase', '/ondo', '/xstocks', '/bstocks']) expect(t).toContain(`(https://pegproof.com${path}`);
    expect(t).toMatch(/Robinhood, Coinbase, Ondo, xStocks and bStocks/);
  });

  it('/docs describes the comparison routes', async () => {
    const html = await (await get('/docs')).text();
    for (const route of ['GET /v1/lookup/{address}', 'GET /v1/stock/{ticker}', 'GET /v1/issuers']) expect(html).toContain(route);
  });

  it('llms.txt and /docs point to the MCP server', async () => {
    expect(llmsTxt()).toContain('(https://pegproof.com/mcp)');
    const html = await (await app.fetch(new Request('https://x/docs'), env)).text();
    expect(html).toContain('id="mcp"');
    expect(html).toContain('<code>POST /mcp</code>');
    for (const t of mcpServerCard().tools) expect(html, t.name).toContain(`<code>${t.name}</code>`);
  });
});

// Files agent directories asked for and got 404 (Cloudflare, 11-10..11-17): SEP-2127's MCP Server Card at
// <streamable-http-url>/server-card, an AI Catalog at /.well-known/ai-catalog.json and at ARD's newer
// /.well-known/ard.json, and Glama's claim file. OAuth metadata stays 404 on purpose: nothing here asks
// for authorization, and a 404 is how a client learns that.
const VERDICT_WORDS = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i;

describe('agent discovery files', () => {
  beforeEach(() => __resetGuardianForTest());

  it('/mcp/server-card is the Server Card v1: identity and the endpoint, no tools, with the card media type and CORS', async () => {
    const res = await get('/mcp/server-card');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/mcp-server-card+json');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET');
    expect(res.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, If-None-Match');
    expect(res.headers.get('Access-Control-Expose-Headers')).toBe('ETag');
    expect(res.headers.get('ETag')).toBeTruthy();
    const card = (await res.json()) as any;
    expect(card).toEqual(serverCard());
    expect(card.$schema).toBe('https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
    expect(SERVER_CARD_SCHEMA).toBe(card.$schema);
    expect(card.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    // The same identity as the older card and the registry entry, so the two cannot disagree.
    const old = mcpServerCard();
    expect(card).toMatchObject({ name: old.name, version: old.version, description: old.description, title: old.title, websiteUrl: old.websiteUrl });
    expect(card.description.length).toBeLessThanOrEqual(100);
    expect(card).not.toHaveProperty('tools');
    expect(card.remotes).toEqual([{ type: 'streamable-http', url: 'https://pegproof.com/mcp', supportedProtocolVersions: [...MCP_PROTOCOL_VERSIONS] }]);
    expect(card.icons).toEqual([{ src: 'https://pegproof.com/icon-256.png', mimeType: 'image/png', sizes: ['256x256'] }]);
  });

  it('a conditional GET of the card gets a 304, and a preflight gets 204 with the card CORS', async () => {
    const first = await get('/mcp/server-card');
    const tag = first.headers.get('ETag')!;
    const again = await app.fetch(new Request('https://x/mcp/server-card', { headers: { 'If-None-Match': tag } }), env);
    expect(again.status).toBe(304);
    const pre = await app.fetch(new Request('https://x/mcp/server-card', { method: 'OPTIONS' }), env);
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(pre.headers.get('Access-Control-Allow-Methods')).toBe('GET');
    expect(pre.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, If-None-Match');
  });

  it('/.well-known/mcp/server-card.json, the path some crawlers guess, is the same card', async () => {
    const res = await get('/.well-known/mcp/server-card.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/mcp-server-card+json');
    expect(await res.json()).toEqual(serverCard());
  });

  it('/.well-known/ai-catalog.json is an AI Catalog: the MCP server card and the OpenAPI document, each URL served here', async () => {
    const res = await get('/.well-known/ai-catalog.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/ai-catalog+json');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const cat = (await res.json()) as any;
    expect(cat).toEqual(aiCatalog(true));
    expect(cat.specVersion).toBe('1.0');
    expect(cat.host).toMatchObject({ displayName: 'pegproof', identifier: 'pegproof.com', documentationUrl: 'https://pegproof.com/docs' });
    expect(cat.entries.map((e: any) => [e.type, e.url])).toEqual([
      ['application/mcp-server-card+json', 'https://pegproof.com/mcp/server-card'],
      ['application/vnd.oai.openapi+json', 'https://pegproof.com/openapi.json'],
    ]);
    const ids = cat.entries.map((e: any) => e.identifier);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of cat.entries) {
      // ARD requires identifier, displayName and type, urn:air identifiers, and exactly one of url or data.
      expect(e.identifier).toMatch(/^urn:air:pegproof\.com:[a-z0-9-]+:[a-z0-9-]+$/);
      expect(e.displayName.length).toBeGreaterThan(0);
      expect('url' in e !== 'data' in e).toBe(true);
      expect(e.description).not.toMatch(VERDICT_WORDS);
      for (const q of e.representativeQueries ?? []) expect(q).not.toMatch(VERDICT_WORDS);
      expect((await get(new URL(e.url).pathname)).status, e.url).toBe(200);
    }
  });

  it('/.well-known/ard.json, ARD\'s primary path, is the same manifest as JSON', async () => {
    const res = await get('/.well-known/ard.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual(aiCatalog(true));
  });

  it("/.well-known/glama.json names the public contact as maintainer, Glama's domain claim for the listed connector", async () => {
    const res = await get('/.well-known/glama.json');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ $schema: 'https://glama.ai/mcp/schemas/connector.json', maintainers: [{ email: CONTACT_EMAIL }] });
  });

  it('OAuth metadata stays 404: neither the MCP server nor the API asks for authorization', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp']) {
      expect((await get(path)).status, path).toBe(404);
    }
  });

  it('llms.txt links the server card and the catalog', async () => {
    expect(llmsTxt()).toContain('(https://pegproof.com/mcp/server-card)');
    expect(llmsTxt()).toContain('(https://pegproof.com/.well-known/ai-catalog.json)');
  });
});
