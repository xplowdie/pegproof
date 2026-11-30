import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { applySchema } from './helpers/d1-budget.js';
import { renderMovers } from '../src/render/index-page.js';

const get = async (path: string) => (await app.fetch(new Request(`https://x${path}`), env)).text();
const main = (h: string) => h.slice(h.indexOf('<main'), h.indexOf('</main>'));
const side = (h: string) => h.slice(h.indexOf('<aside class="sidebar">'), h.indexOf('</aside>'));
const rail = (h: string) => {
  const at = h.indexOf('<nav class="otp"');
  return at < 0 ? [] : [...h.slice(at, h.indexOf('</nav>', at)).matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
};
const h2ids = (h: string) => [...main(h).matchAll(/<h2 id="([^"]+)"/g)].map((m) => m[1]);

describe('the reading pages: On this page from their headings, and the menu marks them', () => {
  beforeEach(async () => applySchema(env.DB));

  for (const [path, current] of [
    ['/methodology', '/methodology'],
    ['/docs', '/docs'],
    ['/docs/mcp', '/docs'],
  ] as const) {
    it(`${path}: one rail link per section, in order; "${current}" marked in the menu`, async () => {
      const h = await get(path);
      const ids = h2ids(h);
      expect(ids.length).toBeGreaterThan(3);
      expect(rail(h)).toEqual(ids);
      expect(side(h)).toContain(`href="${current}" aria-current="page"`);
    });
  }

  it('/docs: every section heading has an anchor, and the ones linked from elsewhere keep theirs', async () => {
    const m = main(await get('/docs'));
    expect(m).not.toMatch(/<h2>/);
    // The contract page's anchors: a heading reworded must not move its link.
    expect([...m.matchAll(/<h2 id="([^"]+)"/g)].map((x) => x[1])).toEqual([
      'versioning', 'errors', 'token-resolution', 'common-envelope', 'the-kind-enum', 'units',
      'what-ledger-coverage-promises-and-what-it-does-not-promise', 'cors-cache-etag', 'free-routes',
      'citable-series-free', 'address-lookup', 'comparison', 'json-data-routes', 'mcp', 'what-health-reports',
    ]);
  });

  it('/methodology keeps #verifying-independently', async () => {
    expect(main(await get('/methodology'))).toContain('<h2 id="verifying-independently">');
  });

  for (const [path, current] of [
    ['/reports', '/reports'],
    ['/events', '/events'],
    ['/events/robinhood', '/events'],
  ] as const) {
    it(`${path} marks "${current}" in the menu`, async () => {
      expect(side(await get(path))).toContain(`href="${current}" aria-current="page"`);
    });
  }

  it("the weekly report's movers say who grew and who shrank, as on /robinhood", () => {
    expect(renderMovers(undefined)).toContain('<h2>Who grew, who shrank</h2>');
    expect(renderMovers(undefined)).not.toContain('Growing / shrinking');
  });
});

describe('In short, at the top of /methodology and /docs', () => {
  beforeEach(async () => applySchema(env.DB));

  for (const path of ['/methodology', '/docs']) {
    it(`${path}: three or four sentences before the first section, each link to a section of the page`, async () => {
      const m = main(await get(path));
      const at = m.indexOf('<p class="in-short">');
      expect(at).toBeGreaterThan(m.indexOf('</h1>'));
      expect(at).toBeLessThan(m.indexOf('<h2'));
      const p = m.slice(at, m.indexOf('</p>', at));
      const sentences = p.replace(/<[^>]+>/g, '').split(/\.\s/).length;
      expect(sentences).toBeGreaterThanOrEqual(3);
      expect(sentences).toBeLessThanOrEqual(4);
      const links = [...p.matchAll(/href="#([^"]+)"/g)].map((x) => x[1]!);
      expect(links.length).toBeGreaterThan(1);
      for (const id of links) expect(m, id).toContain(` id="${id}"`);
    });
  }

  it('/methodology: the reconciliation sentence names the tokens it covers, as its section does', async () => {
    const p = main(await get('/methodology')).match(/<p class="in-short">[\s\S]*?<\/p>/)![0];
    expect(p).toContain('About once an hour, every token with a balance snapshot has its whole mint and burn history added up and compared with its supply');
  });
});

it("the methodology's summary says what an answer names, as its section does: the contract, block or document", async () => {
  await applySchema(env.DB);
  const m = main(await get('/methodology'));
  const p = m.slice(m.indexOf('<p class="in-short">'), m.indexOf('</p>', m.indexOf('<p class="in-short">')));
  expect(p).toContain('each answer naming the contract, block or document it comes from');
});
