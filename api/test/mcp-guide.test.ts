import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { llmsTxt, sitemapXml } from '../src/discovery.js';
import { TOOLS, toolsFor } from '../src/mcp/tools.js';
import { renderMcpGuidePage } from '../src/render/mcp-guide-page.js';
import { MCP_RATE_LIMIT_PER_MINUTE } from '../src/render/privacy-page.js';

const get = async (path: string) => app.fetch(new Request(`https://x${path}`), env);
const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend|risky|trust/i;
const mainOf = (html: string) => html.slice(html.indexOf('<main'), html.indexOf('</main>'));

describe('/docs/mcp: the guide a connector directory links to', () => {
  it('is a page with an hour of cache', async () => {
    const res = await get('/docs/mcp');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    const html = await res.text();
    expect(html).toContain('<title>pegproof — MCP server guide</title>');
    expect(html).toContain('<h1>Use pegproof from an AI assistant</h1>');
  });

  it('says what it is for: read-only, free, no account, not advice', async () => {
    const main = mainOf(await (await get('/docs/mcp')).text());
    expect(main).toContain('Every tool only reads');
    expect(main).toContain('free, with no account and no key');
    expect(main).toContain('not advice');
  });

  it('says how to add it in Claude, in Claude Code and in any other client', async () => {
    const main = mainOf(await (await get('/docs/mcp')).text());
    expect(main).toContain('<code>https://pegproof.com/mcp</code>');
    // claude.ai's own wording (claude.com/docs/connectors/custom/add-unlisted).
    for (const step of ['<strong>Add</strong>', '<strong>Add custom connector</strong>', '<strong>Continue</strong>', '<strong>No sign-in</strong>'])
      expect(main).toContain(step);
    expect(main).toContain('<code>claude mcp add --transport http pegproof https://pegproof.com/mcp</code>');
    expect(main).toContain('Streamable HTTP');
  });

  it('documents every tool the server lists, so a new tool cannot ship without its line', async () => {
    const main = mainOf(await (await get('/docs/mcp')).text());
    for (const t of toolsFor(false)) expect(main, t.name).toContain(`<td><code>${t.name}</code></td>`);
    // With the Solana reading on, its two tools too; off, neither is named.
    const on = mainOf(renderMcpGuidePage(true));
    for (const t of TOOLS) expect(on, t.name).toContain(`<td><code>${t.name}</code></td>`);
    expect(main).not.toContain('get_solana');
  });

  it('gives at least three example requests, each naming a tool the server has', async () => {
    for (const solana of [false, true]) {
      const main = mainOf(solana ? renderMcpGuidePage(true) : await (await get('/docs/mcp')).text());
      const asks = [...main.matchAll(/<li class="ask"><q>[^<]+<\/q> uses <code>([a-z_]+)<\/code>/g)].map((m) => m[1]);
      expect(asks.length).toBeGreaterThanOrEqual(3);
      const names = new Set(toolsFor(solana).map((t) => t.name));
      for (const tool of asks) expect(names.has(tool!), tool).toBe(true);
      // One example per tool: a reviewer can try each tool from this list alone.
      expect(new Set(asks), String(solana)).toEqual(names);
    }
  });

  it('says what to do when a call is refused, with the limit wrangler.jsonc sets', async () => {
    const main = mainOf(await (await get('/docs/mcp')).text());
    expect(main).toContain(`Above ${MCP_RATE_LIMIT_PER_MINUTE} requests a minute from one address`);
    expect(main).toContain('<code>429</code>');
    expect(main).toContain('<code>Retry-After</code>');
    expect(main).toContain('<code>503</code>');
    expect(main).toContain('<a href="/status">');
  });

  it('claims an as-of block only for the answers that carry one; the two list lookups carry when the list was read', async () => {
    // check_address and list_address_issuers carry no state_as_of_block or ledger_as_of_block,
    // find_token carries neither a block nor a list date, and the incidents feed has no state_as_of_block.
    const main = mainOf(await (await get('/docs/mcp')).text());
    expect(main).toContain(
      '<strong>How recent.</strong> The supply, event, incident and snapshot answers say the block they are as of (<code>ledger_as_of_block</code>, and <code>state_as_of_block</code> for one token&#39;s figures); <code>check_address</code> and <code>list_address_issuers</code> say when each list was read. The assistant can quote both.'
    );
    expect(main).not.toContain('Every data answer says the block');
  });

  it('/docs names the full-history check on the token route', async () => {
    const main = mainOf(await (await get('/docs')).text());
    const at = main.indexOf('<tr><td><code>GET /api/v1/token/{address|ticker}</code>');
    const row = main.slice(at, main.indexOf('</tr>', at));
    expect(row).toContain('<code>history</code>: the hourly check of its supply against its full mint and burn history');
    expect(row).toContain('<code>snap_block</code>');
  });

  it("names Claude's connector directory, where pegproof is listed (published 2026-11-28)", async () => {
    const main = mainOf(await (await get('/docs/mcp')).text());
    expect(main).toContain('<a href="https://claude.ai/directory/connectors/pegproof">');
  });

  it('/docs states the MCP server\'s own limit', async () => {
    const main = mainOf(await (await get('/docs')).text());
    expect(main).toContain(`It has its own limit of ${MCP_RATE_LIMIT_PER_MINUTE} requests a minute per client IP.`);
  });

  it("/changes dates the directory listing", async () => {
    const main = mainOf(await (await get('/changes')).text());
    expect(main).toContain("Claude&#39;s connector directory");
  });

  it("describes find_token's answer as it now is: every issuer's token of the same stock, chain by chain", async () => {
    const main = mainOf(await (await get('/docs/mcp')).text());
    expect(main).toContain('then every other issuer&#39;s token of the same stock, chain by chain (Coinbase on Base, Ondo, xStocks and bStocks)');
    expect(main).not.toContain('listed tokens with that name');
  });

  it('links privacy, the contact address and the source', async () => {
    const main = mainOf(await (await get('/docs/mcp')).text());
    expect(main).toContain('<a href="/privacy">');
    expect(main).toContain('<a href="mailto:hello@pegproof.com">hello@pegproof.com</a>');
    expect(main).toContain('<a href="https://github.com/xplowdie/pegproof">');
  });

  it('carries no verdict and no payment wording', async () => {
    const main = mainOf(await (await get('/docs/mcp')).text());
    expect(main).not.toMatch(VERDICT);
    expect(main).not.toMatch(/x402|USDC|wallet pays|price|per call/i);
  });

  it('is reachable: from the API docs, the sitemap and llms.txt', async () => {
    expect(mainOf(await (await get('/docs')).text())).toContain('<a href="/docs/mcp">');
    expect(sitemapXml()).toContain('<loc>https://pegproof.com/docs/mcp</loc>');
    expect(llmsTxt()).toContain('(https://pegproof.com/docs/mcp)');
  });
});

describe('/docs after everything went free', () => {
  it('no longer speaks of costs or paid routes', async () => {
    const main = mainOf(await (await get('/docs')).text());
    expect(main).not.toContain('what each route costs');
    expect(main).not.toContain('payment required');
    expect(main).not.toMatch(/paid route/i);
  });
});
