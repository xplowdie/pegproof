import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { B20_AAVE_TOKENS, renderB20Page } from '../src/render/b20-page.js';
import { CHANGES } from '../src/changes.js';

describe('/coinbase (was /b20): Coinbase stock tokens on Base', () => {
  it('is served with the B20 switch off as the static page, with an hour of cache', async () => {
    const res = await app.fetch(new Request('https://x/coinbase'), env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    const html = await res.text();
    expect(html).toContain('<title>pegproof — Coinbase stock tokens on Base</title>');
    expect(html).toContain('</nav></footer>');
  });

  it('lists the eight tokens Aave assesses as collateral, each with its Base contract linked', () => {
    const html = renderB20Page();
    expect(B20_AAVE_TOKENS.map((t) => t.symbol)).toEqual(['AAPLc', 'AMZNc', 'GOOGLc', 'METAc', 'MSFTc', 'NVDAc', 'SPCXc', 'TSLAc']);
    for (const t of B20_AAVE_TOKENS) {
      expect(t.address).toMatch(/^0xb2[0-9a-f]{38}$/);
      expect(html).toContain(`https://basescan.org/address/${t.address}`);
    }
  });

  it('says what is checked and what is not, and publishes no results yet', () => {
    const html = renderB20Page();
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>')).toLowerCase();
    for (const heading of ['what is checked', 'what this does not cover', 'results']) expect(main).toContain(heading);
    expect(main).toContain('custod');
    // Results come with the first report: the page carries no check outcome.
    for (const outcome of ['diff 0', 'reconcile', 'match']) expect(main).not.toContain(outcome);
  });

  it('is in the sitemap as /coinbase', async () => {
    const xml = await (await app.fetch(new Request('https://x/sitemap.xml'), env)).text();
    expect(xml).toContain('<loc>https://pegproof.com/coinbase</loc>');
  });

  it('its "What\'s new" entry links /coinbase', () => {
    expect(CHANGES.find((c) => c.id === '2026-11-09-coinbase-base')!.link).toBe('/coinbase');
  });
});
