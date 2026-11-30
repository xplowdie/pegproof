/**
 * Shared HTML shell for every public HTML page — one shell so every page looks and behaves the
 * same, rather than each page re-inventing its own chrome. ONE inline <style> (styles.ts), no
 * framework, no build step. Without JavaScript the page is light and fully readable, the menu
 * opens by checkbox; with it, the sidebar toggle switches to dark (theme.ts).
 */
import { CHART_SCRIPT, TABLE_SCRIPT, chartHeadTags } from './chart-assets.js';
import { PAGE_CSS, PRELOAD_FONTS } from './styles.js';
import { monoClass, THEME_HEAD_SCRIPT, THEME_TOGGLE_SCRIPT } from './theme.js';
import { slugify } from './markdown.js';

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** "Robinhood's", but "Ondo Global Markets'" and "xStocks'": a name ending in s takes the apostrophe only. */
export function possessive(name: string): string {
  return name.endsWith('s') ? `${name}'` : `${name}'s`;
}

/** The href of a token page, URL-encoded and then HTML-escaped, ready for an attribute. */
export function tokenHref(tickerOrAddress: string): string {
  return escapeHtml(`/t/${encodeURIComponent(tickerOrAddress)}`);
}

/** The block (and time) a page's figures were read at, for the footer. */
export interface AsOf {
  block: number;
  time: string | null;
}

/** A timestamp as readers see it, "2026-10-08 09:50 UTC": no seconds, no "T" or "Z". Takes an
 * ISO string or epoch milliseconds. JSON and CSV keep the ISO form. */
export function formatUtc(t: string | number): string {
  const ms = typeof t === 'number' ? t : Date.parse(t);
  if (!Number.isFinite(ms)) return String(t);
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** "as of block 83,210,978 at 2026-10-08 09:50 UTC": the same format on every page. */
export function formatAsOf(a: AsOf): string {
  const time = a.time === null ? '' : ` at ${formatUtc(a.time)}`;
  return `as of block ${a.block.toLocaleString('en-US')}${time}`;
}

export interface LayoutOptions {
  /** Left out on a page with nothing to date, and the footer then says nothing about time. */
  asOf?: AsOf;
  /** Loads uPlot and the chart enhancement; the body must carry a #chart-data island. */
  charts?: boolean;
  /** Enables the client-side filter and sort of table#tokens. */
  tableTools?: boolean;
  /** The reading column: narrow, serif body text (reports, methodology, docs). */
  reading?: boolean;
  /** One more inline enhancement script for this page, run after the shared ones. */
  script?: string;
  /** The page's sections, for "On this page": a rail on wide screens, a disclosure under the title. */
  contents?: readonly { id: string; label: string }[];
  /** false: the list only as the wide-screen rail, no folded copy under the title on phones. */
  phoneContents?: boolean;
  /** The sidebar link to mark as the current section (its href). */
  current?: string;
}

export const SITE_NAV: readonly { href: string; label: string }[] = [
  { href: '/', label: 'Overview' },
  { href: '/compare', label: 'Stocks' },
  { href: '/events', label: 'Events' },
  { href: '/reports', label: 'Reports' },
  // No page of its own yet: the methodology's section on checking the figures independently.
  { href: '/methodology#verifying-independently', label: 'Verify it yourself' },
  { href: '/methodology', label: 'How we check' },
  { href: '/docs', label: 'API and MCP' },
];

/** `sub`: an issuer's own sub-pages, listed under it. */
export const SIDEBAR_ISSUERS: readonly { href: string; name: string; mono: string; sub?: readonly { href: string; label: string }[] }[] = [
  {
    href: '/robinhood',
    name: 'Robinhood',
    mono: 'R',
    sub: [
      { href: '/robinhood/tokens', label: 'All tokens' },
      { href: '/robinhood/blocked', label: 'Blocked addresses' },
    ],
  },
  { href: '/xstocks', name: 'xStocks', mono: 'x' },
  { href: '/ondo', name: 'Ondo', mono: 'O' },
  { href: '/coinbase', name: 'Coinbase', mono: 'C' },
  { href: '/bstocks', name: 'bStocks', mono: 'b' },
];

const BRAND_MARK =
  '<svg class="brand-mark" viewBox="0 0 84 64" width="17" height="13" aria-hidden="true"><rect width="84" height="20" rx="4"/><rect y="44" width="84" height="20" rx="4"/></svg>';

/** The brand, ticker search, the site's sections, the issuers and the theme toggle. On a wide
 * screen a sidebar; below 1024 px a top bar where search and the menu fold behind "Search" and
 * "Menu": two visually hidden checkboxes, named by their visible labels, whose `:checked ~` rules
 * open them, so the menu works without JavaScript. They come before what they open because a `~`
 * rule only reaches later siblings. The toggle starts hidden: without JavaScript it could do
 * nothing, and the page stays light. */
export function renderSidebar(current?: string): string {
  const mark = (href: string) => (href === current ? ' aria-current="page"' : '');
  const nav = SITE_NAV.map((l) => `<a href="${escapeHtml(l.href)}"${mark(l.href)}>${escapeHtml(l.label)}</a>`).join('');
  const issuers = SIDEBAR_ISSUERS.map(
    (i) =>
      `<a href="${escapeHtml(i.href)}"${mark(i.href)}><span class="${monoClass(i.href.slice(1))}" aria-hidden="true">${escapeHtml(i.mono)}</span>${escapeHtml(i.name)}</a>` +
      (i.sub ?? []).map((s) => `<a class="side-sub" href="${escapeHtml(s.href)}"${mark(s.href)}>${escapeHtml(s.label)}</a>`).join('')
  ).join('');
  return `<aside class="sidebar">
<a class="brand" href="/"><span class="brand-name">pegproof</span>${BRAND_MARK}</a>
<input class="hs-toggle" type="checkbox" id="hs-search">
<label class="hs-btn hs-search-btn" for="hs-search">Search</label>
<input class="hs-toggle" type="checkbox" id="hs-menu">
<label class="hs-btn" for="hs-menu">Menu</label>
<form class="search" action="/search" method="get" role="search"><label class="sr" for="q">Stock, ticker or address</label><input id="q" name="q" placeholder="Stock, ticker or address" autocomplete="off" spellcheck="false"> <button type="submit">Go</button></form>
<nav class="site-nav" aria-label="Site">${nav}</nav>
<nav class="issuer-nav" aria-label="Issuers"><p class="side-h">Issuers</p>${issuers}</nav>
<button id="theme-toggle" class="theme-toggle" type="button" hidden aria-pressed="false">Dark theme</button>
</aside>`;
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
/** Rendered heading HTML as plain text: tags dropped, the entities escapeHtml writes decoded. */
const headingText = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e]!);

/** A page's "On this page" items from its rendered h2 headings with ids, in order; built from the page
 * itself so the list stays right when the text changes. */
export function headingContents(body: string): { id: string; label: string }[] {
  return [...body.matchAll(/<h2 id="([^"]+)"[^>]*>([\s\S]*?)<\/h2>/g)].map((m) => ({ id: m[1]!, label: headingText(m[2]!) }));
}

/** Gives every h2 without an id one from its text (slugify, as the markdown pages do), unique on the page:
 * a repeated slug gets -2, -3. Headings that have an id keep it, so links into the page still land. */
export function withHeadingIds(body: string): string {
  const used = new Set([...body.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!));
  return body.replace(/<h2>([\s\S]*?)<\/h2>/g, (_, inner: string) => {
    const base = slugify(headingText(inner));
    let id = base;
    for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
    used.add(id);
    return `<h2 id="${id}">${inner}</h2>`;
  });
}

/** "On this page": a rail (wide screens) or a disclosure (narrower); CSS shows one at a time. */
export function renderContents(items: readonly { id: string; label: string }[], variant: 'rail' | 'phone'): string {
  const links = items.map((i) => `<a href="#${escapeHtml(i.id)}">${escapeHtml(i.label)}</a>`).join('');
  return variant === 'rail'
    ? `<nav class="otp" aria-label="On this page"><p class="otp-h">On this page</p>${links}</nav>`
    : `<details class="otp-phone"><summary>On this page</summary>${links}</details>`;
}

/** A link to a fold, or to something inside one, opens that fold, on a click or on arrival with it in
 * the address (an answer's sentence and its evidence in How we know; /robinhood#how-freeze from the
 * blocked page; /methodology#flags). A closed fold would otherwise scroll into view and show nothing.
 * Enhancement only. */
export const FOLD_LINK_SCRIPT = `(function () {
  function open(id) {
    var t = id ? document.getElementById(id) : null;
    var fold = t && t.closest ? t.closest('details') : null;
    if (fold) fold.open = true;
  }
  open(location.hash.slice(1));
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href^="#"]') : null;
    if (a) open(a.getAttribute('href').slice(1));
  });
})();`;

/** Marks the rail link of the section being read: the last one whose top has passed 40% of the
 * screen, so a section inside another (How we know inside Who controls) wins over its container; at
 * the bottom, the one picked in the rail if on screen, else the last one on screen, however short. Enhancement only: without it the rail is a plain
 * list of links. */
export const CONTENTS_SCRIPT = `(function () {
  var rail = document.querySelector('.otp');
  if (!rail) return;
  var links = Array.prototype.slice.call(rail.querySelectorAll('a[href^="#"]'));
  var targets = links.map(function (a) { return document.getElementById(a.getAttribute('href').slice(1)); });
  var queued = false;
  function mark() {
    queued = false;
    var h = window.innerHeight;
    var bottom = window.scrollY + h >= document.documentElement.scrollHeight - 2;
    var line = bottom ? h : h * 0.4;
    var current = null;
    for (var i = 0; i < links.length; i++) if (targets[i] && targets[i].getBoundingClientRect().top <= line) current = links[i];
    // At the bottom several short sections share the screen: the one picked in the rail wins.
    if (bottom) for (var j = 0; j < links.length; j++) if (links[j].getAttribute('href') === window.location.hash && targets[j] && targets[j].getBoundingClientRect().top < h) current = links[j];
    links.forEach(function (a) {
      if (a === current) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    });
  }
  window.addEventListener('scroll', function () {
    if (!queued) { queued = true; window.requestAnimationFrame(mark); }
  }, { passive: true });
  mark();
})();`;

/** The phone disclosure goes right after the page's title, or opens the page without one. */
function withPhoneContents(body: string, items: readonly { id: string; label: string }[]): string {
  const details = renderContents(items, 'phone');
  const at = body.indexOf('</h1>');
  return at === -1 ? `${details}\n${body}` : `${body.slice(0, at + 5)}${details}${body.slice(at + 5)}`;
}

export function renderLayout(title: string, body: string, opts: LayoutOptions): string {
  const contents = opts.contents && opts.contents.length > 0 ? opts.contents : null;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${PRELOAD_FONTS.map((f) => `<link rel="preload" href="${f}" as="font" type="font/woff2" crossorigin>`).join('\n')}
<title>${escapeHtml(title)}</title>
<link rel="alternate" type="application/rss+xml" title="pegproof: what's new" href="/changes.xml">
<script>${THEME_HEAD_SCRIPT}</script>
${opts.charts ? chartHeadTags() : ''}
<style>
${PAGE_CSS}
</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div class="frame">
${renderSidebar(opts.current)}
<div class="column"><div class="page-body${contents ? ' has-otp' : ''}"><main id="main"${opts.reading ? ' class="reading"' : ''}>
${contents && opts.phoneContents !== false ? withPhoneContents(body, contents) : body}
</main>${contents ? renderContents(contents, 'rail') : ''}</div>
<footer><p class="footer-note">pegproof has no token. Any token that uses the name is not ours.</p><nav class="link-row"><a href="/methodology">Methodology</a><a href="/docs">API docs</a><a href="/status">Status</a><a href="/changes">What's new</a><a href="/privacy">Privacy</a><a href="https://github.com/xplowdie/pegproof">Source (GitHub)</a><a href="https://github.com/xplowdie/rwa-registry">Registry (GitHub)</a><a href="https://creativecommons.org/licenses/by/4.0/">CC-BY-4.0</a></nav>${opts.asOf ? escapeHtml(formatAsOf(opts.asOf)) : ''}</footer></div>
</div>
<script>
/* Progressive enhancement only — every page reads correctly without this. One delegated listener
   for every "copy address" button on the page (present and future rows alike), rather than an
   inline handler per button: a button's address lives in its own "data-copy" attribute (an HTML
   attribute value, which escapeHtml above is the correct primitive for) instead of being
   interpolated into a JavaScript string, which HTML-entity escaping does NOT make safe — entities
   decode before a script parses, so that combination is the shape of script injection even when
   today's inputs (checksummed on-chain addresses) happen to be safe. A copy button rendered
   hidden is shown only where a clipboard exists: without one it could do nothing. */
${FOLD_LINK_SCRIPT}
if (navigator.clipboard) document.querySelectorAll('.copy-btn[hidden]').forEach(function (b) { b.hidden = false; });
document.addEventListener('click', function (e) {
  var btn = e.target && e.target.closest ? e.target.closest('.copy-btn') : null;
  if (!btn) return;
  var value = btn.getAttribute('data-copy');
  if (!value || !navigator.clipboard) return;
  navigator.clipboard.writeText(value);
  var prev = btn.textContent;
  btn.textContent = '✓';
  setTimeout(function () { btn.textContent = prev; }, 1500);
});
</script>
<script>${THEME_TOGGLE_SCRIPT}</script>
${opts.charts ? `<script>${CHART_SCRIPT}</script>` : ''}
${opts.tableTools ? `<script>${TABLE_SCRIPT}</script>` : ''}
${contents ? `<script>${CONTENTS_SCRIPT}</script>` : ''}
${opts.script ? `<script>${opts.script}</script>` : ''}
</body>
</html>`;
}
