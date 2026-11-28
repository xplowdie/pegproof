import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import wranglerConfig from '../wrangler.jsonc?raw';
import app from '../src/index.js';
import { sitemapXml } from '../src/discovery.js';
import { MCP_RATE_LIMIT_PER_MINUTE } from '../src/render/privacy-page.js';

const get = async (path: string) => app.fetch(new Request(`https://x${path}`), env);

describe('/privacy', () => {
  it('is served as a page with an hour of cache, and says what is kept', async () => {
    const res = await get('/privacy');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    const html = await res.text();
    expect(html).toContain('<title>pegproof — privacy</title>');
    expect(html).toContain('<h1>Privacy</h1>');
    for (const heading of ['No account, no cookies, no tracking.', 'Your IP address.', 'API calls.', 'MCP server.', 'How long.', 'Shared with no one.', 'Data about tokens.', 'Contact.'])
      expect(html).toContain(`<strong>${heading}</strong>`);
    // A connector directory rejects a policy that does not say who else gets the data.
    // Totals may be published (usage numbers): the sentence promises only what holds.
    expect(html).toContain('pegproof sells nothing and gives no log line and no per-client count to anyone. It may publish totals of its use, such as calls per tool.');
    expect(html).toContain('<a href="mailto:hello@pegproof.com">hello@pegproof.com</a>');
    // Everything is free since 2026-11-27: no payment wording.
    expect(html).toContain('pegproof takes no payments.');
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    expect(main).not.toMatch(/x402|USDC|your own wallet|facilitator/);
  });

  it('states the rate limit wrangler.jsonc configures', async () => {
    const m = /"name": "PUBLIC_LIMITER"[^}]*"limit": (\d+), "period": (\d+)/.exec(wranglerConfig);
    expect(m![2]).toBe('60');
    const mcp = /"name": "MCP_LIMITER"[^}]*"limit": (\d+), "period": (\d+)/.exec(wranglerConfig);
    expect(mcp![2]).toBe('60');
    expect(Number(mcp![1])).toBe(MCP_RATE_LIMIT_PER_MINUTE);
    expect(await (await get('/privacy')).text()).toContain(`to apply the rate limit (${m![1]} requests a minute, ${mcp![1]} on the MCP server)`);
  });

  it('holds what it says: no cookie set, no script from another origin, on the pages a reader opens first', async () => {
    for (const path of ['/', '/privacy', '/docs', '/robinhood', '/t/TSLA']) {
      const res = await get(path);
      expect(res.headers.get('Set-Cookie'), path).toBeNull();
      const html = await res.text();
      const external = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((s) => s[1]).filter((src) => /^(https?:)?\/\//.test(src!));
      expect(external, path).toEqual([]);
    }
  });

  it('is linked from every page footer and listed in the sitemap', async () => {
    expect(await (await get('/methodology')).text()).toContain('<a href="/privacy">Privacy</a>');
    expect(sitemapXml()).toContain('<loc>https://pegproof.com/privacy</loc>');
  });
});

describe('the footer', () => {
  it('links the source code (open source since 2026-11-27) next to the registry', async () => {
    // One layout renders every footer; pages without a D1 read keep this test free of fixtures.
    for (const path of ['/docs', '/privacy', '/methodology']) {
      const html = await (await get(path)).text();
      expect(html, path).toContain('<a href="https://github.com/xplowdie/pegproof">Source (GitHub)</a><a href="https://github.com/xplowdie/rwa-registry">Registry (GitHub)</a>');
    }
  });
});
