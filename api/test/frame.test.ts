import { describe, expect, it } from 'vitest';
import { CONTENTS_SCRIPT, headingContents, renderLayout, SIDEBAR_ISSUERS, SITE_NAV, withHeadingIds } from '../src/render/layout.js';
import { slugify } from '../src/render/markdown.js';
import { PAGE_CSS } from '../src/render/styles.js';

const page = (body: string, opts = {}) => renderLayout('t', body, opts);
const plain = page('<h1>Title</h1><p>x</p>');
const sidebar = plain.slice(plain.indexOf('<aside class="sidebar">'), plain.indexOf('</aside>'));

describe('the frame', () => {
  it('the sidebar holds the brand, search, the seven sections, the five issuers and the toggle, in that order', () => {
    expect(sidebar).toMatch(/^<aside class="sidebar">\n<a class="brand" href="\/"><span class="brand-name">pegproof<\/span><svg class="brand-mark"/);
    const at = (s: string) => sidebar.indexOf(s);
    expect(at('<form class="search"')).toBeGreaterThan(at('class="brand"'));
    expect(at('<nav class="site-nav"')).toBeGreaterThan(at('<form class="search"'));
    expect(at('<nav class="issuer-nav"')).toBeGreaterThan(at('<nav class="site-nav"'));
    expect(at('<button id="theme-toggle"')).toBeGreaterThan(at('<nav class="issuer-nav"'));
    expect(SITE_NAV.map((l) => [l.label, l.href])).toEqual([
      ['Overview', '/'], ['Stocks', '/compare'], ['Events', '/events'], ['Reports', '/reports'],
      ['Verify it yourself', `/methodology#${slugify('Verifying independently')}`], ['How we check', '/methodology'], ['API and MCP', '/docs'],
    ]);
    expect(sidebar).toContain(`<nav class="site-nav" aria-label="Site">${SITE_NAV.map((l) => `<a href="${l.href}">${l.label}</a>`).join('')}</nav>`);
    expect(SIDEBAR_ISSUERS.map((i) => [i.name, i.href, i.mono])).toEqual([
      ['Robinhood', '/robinhood', 'R'], ['xStocks', '/xstocks', 'x'], ['Ondo', '/ondo', 'O'], ['Coinbase', '/coinbase', 'C'], ['bStocks', '/bstocks', 'b'],
    ]);
    expect(sidebar).toContain('<a href="/robinhood"><span class="mono-badge mono-robinhood" aria-hidden="true">R</span>Robinhood</a><a class="side-sub" href="/robinhood/tokens">All tokens</a><a class="side-sub" href="/robinhood/blocked">Blocked addresses</a><a href="/xstocks">');
    expect(sidebar).toContain('<a href="/coinbase"><span class="mono-badge mono-coinbase" aria-hidden="true">C</span>Coinbase</a>');
    expect(sidebar).toContain('<a href="/bstocks"><span class="mono-badge" aria-hidden="true">b</span>bStocks</a>');
    expect(sidebar).toContain('<button id="theme-toggle" class="theme-toggle" type="button" hidden aria-pressed="false">Dark theme</button>');
  });

  it("marks an issuer's page and its sub-pages as current", () => {
    const side = (current: string) => { const h = page('<h1>x</h1>', { current }); return h.slice(h.indexOf('<aside class="sidebar">'), h.indexOf('</aside>')); };
    expect(side('/robinhood/blocked')).toContain('<a class="side-sub" href="/robinhood/blocked" aria-current="page">Blocked addresses</a>');
    expect(side('/robinhood/blocked').match(/aria-current="page"/g)).toHaveLength(1);
    expect(side('/ondo')).toContain('<a href="/ondo" aria-current="page">');
  });

  it('marks the current section only', () => {
    const html = page('<p>x</p>', { current: '/' });
    const side = html.slice(html.indexOf('<aside class="sidebar">'), html.indexOf('</aside>'));
    expect(side.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toContain('<a href="/" aria-current="page">Overview</a>');
  });

  it('the brand mark is two bars in the brand colour', () => {
    expect(sidebar).toContain('<svg class="brand-mark" viewBox="0 0 84 64" width="17" height="13" aria-hidden="true"><rect width="84" height="20" rx="4"/><rect y="44" width="84" height="20" rx="4"/></svg>');
    expect(PAGE_CSS).toContain('.brand-mark rect { fill: var(--brand); }');
  });

  it('a skip link leads to the main content', () => {
    expect(plain.indexOf('<a class="skip" href="#main">Skip to content</a>')).toBeLessThan(plain.indexOf('<aside class="sidebar">'));
    expect(plain).toContain('<main id="main">');
    expect(PAGE_CSS).toContain('.skip:focus { top: 8px; }');
  });

  it('each hidden checkbox comes before what it opens, and opens it without JavaScript', () => {
    for (const [box, target] of [['id="hs-search"', '<form class="search"'], ['id="hs-menu"', '<nav class="site-nav"'], ['id="hs-menu"', '<nav class="issuer-nav"'], ['id="hs-menu"', '<button id="theme-toggle"']])
      expect(sidebar.indexOf(box), target).toBeLessThan(sidebar.indexOf(target));
    expect(PAGE_CSS).toContain('#hs-search:checked ~ form.search { display: flex; }');
    expect(PAGE_CSS).toContain('#hs-menu:checked ~ .site-nav, #hs-menu:checked ~ .issuer-nav { display: flex; }');
    // A toggle hidden for want of JavaScript stays hidden when the menu opens.
    expect(PAGE_CSS).toContain('#hs-menu:checked ~ .theme-toggle:not([hidden]) { display: inline-flex; }');
  });

  it('on a wide screen the top bar becomes the sidebar and the contents rail appears', () => {
    expect(PAGE_CSS).toContain('@media (min-width: 1024px) {');
    expect(PAGE_CSS).toContain('@media (min-width: 1280px) {');
  });

  it('the hidden checkboxes leave the tab order once the sidebar shows everything', () => {
    const wide = PAGE_CSS.slice(PAGE_CSS.indexOf('@media (min-width: 1024px) {'), PAGE_CSS.indexOf('@media (min-width: 1280px) {'));
    expect(wide).toContain('.hs-toggle { display: none; }');
  });

  it('only a page with contents gets the rail column; main fills its column inside it', () => {
    expect(plain).toContain('<div class="page-body"><main id="main">');
    expect(page('<h1>x</h1>', { contents: [{ id: 'a', label: 'A' }] })).toContain('<div class="page-body has-otp"><main id="main">');
    const rail = PAGE_CSS.slice(PAGE_CSS.indexOf('@media (min-width: 1280px) {'));
    expect(rail).toContain('.page-body.has-otp { display: grid;');
    expect(rail).toContain('.page-body.has-otp > main { margin: 0; }');
    expect(rail).not.toMatch(/\.page-body \{/);
  });

  it('touch targets are 44 px', () => {
    expect(PAGE_CSS).toContain('.hs-btn, .theme-toggle { min-width: 44px; min-height: 44px; }');
    expect(PAGE_CSS).toMatch(/\.site-nav a, \.issuer-nav a \{[^}]*min-height: 44px;/);
    expect(PAGE_CSS).toMatch(/\.otp-phone > summary \{[^}]*min-height: 44px;/);
  });

  it('smooth scrolling only without a reduced-motion preference', () => {
    expect(PAGE_CSS).toContain('@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }');
  });
});

describe('contents from headings', () => {
  it('lists every h2 with an id, in order, by its text without markup', () => {
    expect(headingContents('<h1>x</h1><h2 id="a">The <code>kind</code> enum</h2><p>t</p><h2 id="b">B &amp; C</h2><h3 id="c">C</h3>')).toEqual([
      { id: 'a', label: 'The kind enum' },
      { id: 'b', label: 'B & C' },
    ]);
  });

  it('gives an h2 without an id one from its text, unique on the page, and keeps the ids already there', () => {
    const html = withHeadingIds('<h2>Units</h2><h2>Units</h2><h2 id="mcp">MCP server</h2><h2>The <code>kind</code> enum</h2>');
    expect(html).toBe('<h2 id="units">Units</h2><h2 id="units-2">Units</h2><h2 id="mcp">MCP server</h2><h2 id="the-kind-enum">The <code>kind</code> enum</h2>');
  });
});

describe('On this page', () => {
  const items = [{ id: 'versions', label: 'Versions' }, { id: 'control', label: 'Who controls each version' }, { id: 'cite', label: 'Cite' }];
  const links = items.map((i) => `<a href="#${i.id}">${i.label}</a>`).join('');

  it('a rail beside the page and a disclosure right after the title', () => {
    const html = page('<h1>Tesla</h1><p>lede</p>', { contents: items });
    expect(html).toContain(`<nav class="otp" aria-label="On this page"><p class="otp-h">On this page</p>${links}</nav>`);
    expect(html).toContain(`<h1>Tesla</h1><details class="otp-phone"><summary>On this page</summary>${links}</details><p>lede</p>`);
    expect(html.match(/class="otp-phone"/g)).toHaveLength(1);
    expect(html).toContain(`<script>${CONTENTS_SCRIPT}</script>`);
  });

  it('without a title the disclosure opens the page', () => {
    expect(page('<p>lede</p>', { contents: items })).toContain(`<main id="main">\n<details class="otp-phone">`);
  });

  it('a page without contents has neither, and no contents script', () => {
    expect(plain).not.toContain('class="otp');
    expect(plain).not.toContain(CONTENTS_SCRIPT);
  });

  // Which link it marks is run in plain Node: test/api-page-scripts.test.ts (Workers refuse code from strings).
  it('the highlight script marks one rail link, on scroll, and does nothing without a rail', () => {
    expect(CONTENTS_SCRIPT).toContain("setAttribute('aria-current', 'true')");
    expect(CONTENTS_SCRIPT).toContain("window.addEventListener('scroll'");
    expect(CONTENTS_SCRIPT).toMatch(/if \(!rail\) return;/);
  });

  it('labels and ids are escaped', () => {
    expect(page('<h1>x</h1>', { contents: [{ id: 'a"b', label: '<i>' }] })).toContain('<a href="#a&quot;b">&lt;i&gt;</a>');
  });
});
