import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { PAGE_CSS, PAGE_CSS_HREF } from '../src/render/styles.js';

// Each page links /css/page-{hash}.css, so the browser keeps the sheet across pages instead of
// reading ~65 KB again with each one.

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };
const get = (path: string) => app.fetch(new Request(`https://x${path}`), env);

describe('/css/page-{hash}.css', () => {
  beforeEach(() => __resetGuardianForTest());

  it('the name carries a hash of the sheet', () => {
    expect(PAGE_CSS_HREF).toMatch(/^\/css\/page-[0-9a-z]+\.css$/);
  });

  it('serves the sheet under its current name, cached for a year', async () => {
    const res = await get(PAGE_CSS_HREF);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(await res.text()).toBe(PAGE_CSS);
  });

  it('an older name (a page cached before a deploy) is sent to the current one, and nothing is stored', async () => {
    const res = await get('/css/page-0ld.css');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(PAGE_CSS_HREF);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await caches.default.match('https://x/css/page-0ld.css')).toBeUndefined();
  });

  it('any other name under /css/ is not found', async () => {
    for (const path of ['/css/page-.css', '/css/other.css', '/css/page-x.css.map', '/css/page-X.css']) {
      expect((await get(path)).status, path).toBe(404);
    }
  });

  it('a page links the sheet the route serves', async () => {
    const html = await (await get('/changes')).text();
    expect(html).toContain(`<link rel="stylesheet" href="${PAGE_CSS_HREF}">`);
    expect(html).not.toContain('<style');
  });
});
