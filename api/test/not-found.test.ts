import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { isProgramPath } from '../src/render/not-found-page.js';

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };
const get = (path: string) => app.fetch(new Request(`https://x${path}`), env);

describe('an unknown address', () => {
  beforeEach(() => __resetGuardianForTest());

  for (const path of ['/nope', '/robinhood/nope', '/Robinhood']) {
    it(`${path}: the site's 404 page, with the menu, search and the way back`, async () => {
      const res = await get(path);
      expect(res.status).toBe(404);
      expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      const html = await res.text();
      const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
      expect(main).toContain('<h1>Page not found</h1>');
      expect(main).toContain('action="/search"');
      for (const href of ['/', '/robinhood', '/compare']) expect(main, href).toContain(`<a href="${href}">`);
      expect(html).toContain('<aside class="sidebar">');
    });
  }

  for (const path of ['/api/v1/nope', '/v1/nope', '/mcp/nope', '/registry.jsonx']) {
    it(`${path}: a program's 404 stays JSON`, async () => {
      const res = await get(path);
      expect(res.status).toBe(404);
      expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
      expect(await res.json()).toEqual({ error: 'Not found.' });
    });
  }

  it('never echoes the address it was asked for', async () => {
    const html = await (await get('/%3Cscript%3Ealert(1)%3C%2Fscript%3E')).text();
    expect(html).not.toContain('alert(1)');
  });

  it('tells program paths from pages', () => {
    expect(['/api/v1/x', '/v1/series', '/mcp', '/mcp/x', '/tokens.csv', '/a/b.json'].map(isProgramPath)).toEqual([true, true, true, true, true, true]);
    expect(['/', '/nope', '/robinhood/nope', '/t/NVDA', '/methodology'].map(isProgramPath)).toEqual([false, false, false, false, false]);
  });
});
