/**
 * The one style sheet every page links (served at PAGE_CSS_HREF, index.ts): the colour tokens (theme.ts), the font faces, then the
 * shared parts — header, label, metric tile, verdict box, dense table, chart frame. Colours appear
 * here only as var(--token); the values live in theme.ts.
 */
import { fnv1a } from '../etag.js';
import { HEAT_FAINT_MAX, HEAT_FAINT_MIN, HEAT_NONE_MIX, ISSUER_MARKS, themeCss } from './theme.js';

export const SERIF_STACK = "'Source Serif 4', Georgia, 'Times New Roman', serif";
export const SANS_STACK = "'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
export const MONO_STACK = "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

/** Served from api/public/fonts/ (sources and OFL notices in api/public/licenses/). The version in
 * each name lets /fonts/* be cached as immutable. */
const SERIF_LATIN = '/fonts/source-serif-4-v15-latin.woff2';
const SERIF_SYMBOLS = '/fonts/source-serif-4-v15-symbols.woff2';
const SANS_LATIN = '/fonts/ibm-plex-sans-v23-latin.woff2';
const SANS_SYMBOLS = '/fonts/ibm-plex-sans-v23-symbols.woff2';
const MONO_LATIN = '/fonts/ibm-plex-mono-v23-latin.woff2';
export const FONT_FILES = [SERIF_LATIN, SERIF_SYMBOLS, SANS_LATIN, SANS_SYMBOLS, MONO_LATIN] as const;
/** The two files nearly every page paints with first. */
export const PRELOAD_FONTS = [SANS_LATIN, SERIF_LATIN];

/** Google Fonts' Latin subset; the symbol files add only ≈ and ≠ (× − – are already Latin). */
const LATIN_RANGE = 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
const SYMBOL_RANGE = 'U+2248, U+2260';
const face = (family: string, weight: string, file: string, range: string) =>
  `@font-face { font-family: '${family}'; font-style: normal; font-weight: ${weight}; font-display: swap; src: url(${file}) format('woff2'); unicode-range: ${range}; }`;

const FONT_CSS = [
  face('Source Serif 4', '600 700', SERIF_LATIN, LATIN_RANGE),
  face('Source Serif 4', '600 700', SERIF_SYMBOLS, SYMBOL_RANGE),
  face('IBM Plex Sans', '400 600', SANS_LATIN, LATIN_RANGE),
  face('IBM Plex Sans', '400 600', SANS_SYMBOLS, SYMBOL_RANGE),
  face('IBM Plex Mono', '400', MONO_LATIN, LATIN_RANGE),
].join('\n');

const BASE_CSS = `* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--text-2); font: 16px/1.55 ${SANS_STACK}; overflow-wrap: break-word; font-variant-numeric: lining-nums; }
a { color: var(--link); text-underline-offset: 3px; }
a:hover { color: var(--ink); }
h1, h2 { font-family: ${SERIF_STACK}; font-weight: 700; color: var(--ink); }
h1 { font-size: 46px; line-height: 1.08; letter-spacing: -0.01em; margin: 20px 0 12px; }
h2 { font-size: 28px; line-height: 1.2; margin: 32px 0 12px; }
h3 { font-family: ${SANS_STACK}; font-size: 18px; font-weight: 600; line-height: 1.3; margin: 16px 0 6px; color: var(--ink); }
code, .mono { font-family: ${MONO_STACK}; font-size: 13px; }
pre { margin: 12px 0; padding: 12px 14px; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; overflow-x: auto; font-family: ${MONO_STACK}; font-size: 13.5px; line-height: 1.45; }
pre code { font-size: inherit; }
main { max-width: 1200px; margin: 0 auto; padding: 0 20px 40px; }
footer { max-width: 1200px; margin: 0 auto; padding: 14px 20px 24px; border-top: 1px solid var(--border); color: var(--muted); font-size: 13px; }
footer nav { margin-bottom: 4px; }
.changes { list-style: none; padding-left: 0; }
.changes li { margin: 0 0 20px; }
.changes h3 { font-size: 17px; margin: 0 0 4px; }
.changes time { color: var(--muted); font-variant-numeric: tabular-nums; }
.footer-note { margin: 0 0 6px; }
.link-row { display: flex; flex-wrap: wrap; gap: 4px 18px; }
details > summary { cursor: pointer; }
.muted { color: var(--muted); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.label { margin: 18px 0 4px; font-size: 12px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; color: var(--accent); }
.lead { margin: 4px 0 16px; max-width: 40em; font-family: ${SANS_STACK}; font-size: 23px; line-height: 1.4; color: var(--fg-strong); }
.figure { font-family: ${SANS_STACK}; font-size: 22px; color: var(--fg-strong); }
.up { color: var(--ok); }
.down { color: var(--down); }
.read-at { font-size: 12.5px; }
.cite code { white-space: normal; }
.copy-btn { padding: 0 5px; border: 1px solid var(--border); border-radius: 4px; background: transparent; color: var(--fg); font-size: 11px; line-height: 1.5; cursor: pointer; }
.banner { margin: 12px 0; padding: 10px 14px; background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--warn); border-radius: 6px; font-size: 14px; }
.movers { display: flex; flex-wrap: wrap; gap: 8px 48px; }`;

/** The frame (layout.ts): mobile first, a top bar whose search and menu open by checkbox; from
 * 1024 px the sidebar, from 1280 px the "On this page" rail. Wide rules live in min-width blocks so
 * nothing wider than a phone applies on one. */
const FRAME_CSS = `html { scroll-behavior: smooth; }
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
.skip { position: absolute; left: 8px; top: -60px; z-index: 10; padding: 10px 14px; border-radius: 6px; background: var(--ink); color: var(--bg); }
.skip:focus { top: 8px; }
.sidebar { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 16px; background: var(--sidebar); border-bottom: 1px solid var(--line); }
.brand { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; margin-right: auto; color: var(--ink); text-decoration: none; }
.brand:hover { color: var(--ink); }
.brand-name { font: 700 21px/1 ${SERIF_STACK}; letter-spacing: -0.01em; }
.brand-mark rect { fill: var(--brand); }
.hs-toggle { position: absolute; width: 1px; height: 1px; margin: 0; opacity: 0; pointer-events: none; }
.hs-btn { display: inline-flex; align-items: center; justify-content: center; padding: 0 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: var(--ink); font-size: 14px; font-weight: 500; cursor: pointer; user-select: none; }
.hs-btn, .theme-toggle { min-width: 44px; min-height: 44px; }
.hs-toggle:checked + .hs-btn { border-color: var(--ink); }
.hs-toggle:focus-visible + .hs-btn { outline: 2px solid var(--link); outline-offset: 2px; }
form.search, .site-nav, .issuer-nav { display: none; }
form.search, .site-nav, .issuer-nav { flex-direction: column; width: 100%; }
#hs-search:checked ~ form.search { display: flex; }
#hs-menu:checked ~ .site-nav, #hs-menu:checked ~ .issuer-nav { display: flex; }
#hs-menu:checked ~ .theme-toggle:not([hidden]) { display: inline-flex; }
form.search { flex-direction: row; gap: 6px; }
form.search input { flex: 1; min-width: 0; min-height: 44px; padding: 0 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: var(--ink); font: 15px/1.3 ${SANS_STACK}; }
form.search button { min-height: 44px; padding: 0 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: var(--ink); font: 500 14px/1 ${SANS_STACK}; cursor: pointer; }
form.search input:focus-visible, form.search button:focus-visible, .theme-toggle:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
.site-nav a, .issuer-nav a { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 0 10px; border-left: 2px solid transparent; border-radius: 0 8px 8px 0; color: var(--text-2); font-size: 15px; text-decoration: none; }
.site-nav a:hover, .issuer-nav a:hover { background: var(--surface); color: var(--ink); }
.site-nav a[aria-current="page"], .issuer-nav a[aria-current="page"] { border-left-color: var(--ink); color: var(--ink); font-weight: 600; }
.issuer-nav a.side-sub { min-height: 40px; padding-left: 44px; font-size: 14px; }
.side-h { margin: 8px 12px 2px; color: var(--muted); font-size: 13px; }
.mono-badge { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 24px; height: 24px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--ink); font: 600 12px/1 ${SANS_STACK}; }
.theme-toggle { display: none; align-items: center; padding: 0 12px; border: 1px solid var(--line); border-radius: 10px; background: transparent; color: var(--text-2); font: 500 14px/1 ${SANS_STACK}; cursor: pointer; }
.theme-toggle[aria-pressed="true"] { border-color: var(--ink); color: var(--ink); }
.theme-toggle[hidden] { display: none; }
.column { min-width: 0; }
.otp { display: none; }
.otp-h { margin: 0 0 6px; color: var(--muted); font-size: 13px; }
.otp a, .otp-phone a { display: flex; align-items: center; padding: 4px 12px; border-left: 2px solid var(--line); color: var(--text-2); font-size: 14px; text-decoration: none; }
.otp a:hover, .otp-phone a:hover { color: var(--ink); }
.otp a[aria-current="true"] { border-left-color: var(--ink); color: var(--ink); font-weight: 600; }
.otp-phone { margin: 4px 0 20px; border: 1px solid var(--line); border-radius: 10px; }
.otp-phone > summary { display: flex; align-items: center; min-height: 44px; padding: 0 14px; color: var(--ink); font-weight: 600; }
.otp-phone > summary:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
.otp-phone a { min-height: 44px; margin: 0 14px; }
.otp-phone[open] { padding-bottom: 8px; }
@media (min-width: 1024px) {
  .frame { display: grid; grid-template-columns: 248px minmax(0, 1fr); }
  .sidebar { position: sticky; top: 0; flex-direction: column; flex-wrap: nowrap; align-items: stretch; align-self: start; gap: 20px; height: 100vh; overflow-y: auto; padding: 22px 18px; border-bottom: 0; border-right: 1px solid var(--line); }
  .brand { margin-right: 0; }
  .hs-btn { display: none; }
  .hs-toggle { display: none; }
  form.search, .site-nav, .issuer-nav { display: flex; }
  .site-nav, .issuer-nav { gap: 2px; }
  .theme-toggle:not([hidden]) { display: inline-flex; align-self: flex-start; }
  main { padding: 36px 40px 64px; }
  footer { padding: 16px 40px 28px; }
  /* The stock page's versions sit two by two, each column under its own head (stock-top.ts). */
  .stock-top .versions, .stock-top .ct-heads, .iss-tiles .versions, .iss-tiles .ct-heads { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 32px; }
  .stock-top .ct-heads > .ct-head + .ct-head, .iss-tiles .ct-heads > .ct-head + .ct-head { display: grid; }
  /* ul.: outranks the one-column rule that comes later in the sheet. */
  ul.holder-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  div.ctl-qs { grid-template-columns: repeat(5, minmax(0, 1fr)); column-gap: 16px; }
}
@media (min-width: 1280px) {
  .page-body.has-otp { display: grid; grid-template-columns: minmax(0, 1fr) 200px; gap: 8px; max-width: 1460px; }
  .page-body.has-otp > main { margin: 0; }
  .otp { position: sticky; top: 0; display: block; align-self: start; padding: 40px 24px 0 0; }
  .otp-phone { display: none; }
}`;

const COMPONENT_CSS = `.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin: 16px 0; }
.tile { padding: 12px 14px; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; }
.tile.ok { border-left: 3px solid var(--ok); }
.tile.warn { border-left: 3px solid var(--warn); }
.tile-label { margin: 0 0 4px; font-size: 12px; color: var(--muted); }
.tile-fig { margin: 0; font-family: ${SANS_STACK}; font-size: 26px; font-weight: 600; line-height: 1.2; color: var(--fg-strong); font-variant-numeric: tabular-nums; overflow-wrap: normal; }
.tile-note { margin: 6px 0 0; font-size: 12.5px; color: var(--muted); }
.verdict { margin: 16px 0; padding: 12px 16px; background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--muted); border-radius: 6px; }
.verdict.ok { border-left-color: var(--ok); }
.verdict.warn { border-left-color: var(--warn); }
.verdict p { margin: 4px 0; }
.verdict-line { margin: 0 0 6px; font-family: ${SANS_STACK}; font-size: 20px; font-weight: 600; color: var(--fg-strong); }
.verdict.warn .verdict-line { color: var(--warn); }
.checklist { margin: 0; padding: 0; list-style: none; }
.table-scroll { position: relative; overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13.5px; font-variant-numeric: tabular-nums; }
thead th { position: sticky; top: 0; padding: 6px 10px; background: var(--bg); border-bottom: 1px solid var(--border); color: var(--muted); font-size: 12px; font-weight: 600; text-align: left; white-space: nowrap; }
tbody td { padding: 6px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
.num { text-align: right; white-space: nowrap; }`;

const CHART_CSS = `figure.chart { margin: 0 0 16px; padding: 12px 14px; background: var(--surface); border: 1px solid var(--border); border-radius: 6px; color: var(--fg-strong); }
figure.chart[data-chart="shares"] { color: var(--ok); }
figure.chart figcaption { margin-bottom: 6px; color: var(--fg-strong); font-weight: 600; }
figure.chart .uplot { color: var(--fg); }
figure.chart .line { fill: none; stroke: currentColor; stroke-width: 1.5; }
figure.chart .grid { stroke: var(--border); }
figure.chart .tick { fill: var(--muted); font-size: 11px; }
figure.chart .hatch { stroke: var(--warn); stroke-width: 2; }
figure.chart .chart-note { margin: 8px 0 0; font-size: 12px; line-height: 1.45; color: var(--muted); }
svg.spark path { fill: none; stroke: var(--muted); stroke-width: 1.2; vector-effect: non-scaling-stroke; }`;

const TOKEN_PAGE_CSS = `.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 40px; padding: 0 16px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--fg-strong); font: 600 14px/1.2 ${SANS_STACK}; text-align: center; text-decoration: none; cursor: pointer; }
.btn:hover { border-color: var(--accent); color: var(--fg-strong); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--bg); }
.btn.primary:hover { color: var(--bg); }
.btn:focus-visible, .chip:focus-visible, .seg-btn:focus-visible, .term:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
.copy-btn[hidden] { display: none; }
.chip { display: inline-flex; align-items: center; min-height: 26px; padding: 0 10px; border: 1px solid var(--border); border-radius: 999px; background: transparent; color: var(--fg); font: 12px/1 ${SANS_STACK}; cursor: pointer; }
.small { font-size: 13px; }
.token-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px 24px; padding: 4px 0 20px; }
.token-head .label { margin-top: 20px; }
.hero-id { min-width: 0; max-width: 100%; }
.token-head h1.ticker { margin: 4px 0 10px; font-size: 52px; font-weight: 700; line-height: 1; letter-spacing: -0.01em; }
.token-head .addr { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 8px; }
.addr-full { min-width: 0; padding: 4px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); overflow-wrap: anywhere; word-break: break-all; }
.token-head .genuine { margin: 0; color: var(--muted); font-size: 14px; }
.token-head .lk-line { margin: 4px 0 0; color: var(--differs); font-size: 14px; }
.hero-actions { display: flex; flex-wrap: wrap; gap: 10px; }
.toc { display: flex; gap: 4px; overflow-x: auto; margin: 0 0 4px; padding: 10px 0; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); font-size: 14px; white-space: nowrap; }
.toc a { padding: 6px 12px; border-radius: 6px; color: var(--muted); text-decoration: none; }
.toc a:hover, .toc a:focus-visible { color: var(--fg-strong); background: color-mix(in srgb, var(--fg) 8%, transparent); }
.card { margin-top: 20px; padding: 20px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; }
.card h2 { margin: 0; font-size: 20px; }
.card h3 { margin: 18px 0 8px; }
.card-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin-bottom: 14px; }
.token-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; align-items: start; }
.token-grid .card { margin-top: 20px; }
.token-main .verdict { margin: 0 0 4px; padding: 0; border: 0; background: transparent; }
.token-main .verdict-line { display: flex; align-items: center; gap: 12px; margin: 0; padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--ok) 35%, transparent); border-radius: 10px; background: color-mix(in srgb, var(--ok) 8%, transparent); font-size: 19px; }
.token-main .verdict-line::before { content: '='; content: '=' / ''; display: inline-flex; flex: none; align-items: center; justify-content: center; width: 34px; height: 34px; border-radius: 50%; background: color-mix(in srgb, var(--ok) 16%, transparent); color: var(--ok); font: 700 17px/1 ${SANS_STACK}; }
.token-main .verdict.warn .verdict-line { border-color: color-mix(in srgb, var(--warn) 40%, transparent); background: color-mix(in srgb, var(--warn) 8%, transparent); }
.token-main .verdict.warn .verdict-line::before { content: '!'; content: '!' / ''; background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
.token-main .verdict.st-differs .verdict-line { border-color: color-mix(in srgb, var(--differs) 40%, transparent); background: var(--differs-tint); }
.token-main .verdict.st-differs .verdict-line::before { content: '≠'; content: '≠' / ''; background: transparent; color: var(--differs); }
.token-main .verdict.st-unchecked .verdict-line { border: 1px dashed var(--muted); background: transparent; }
.token-main .verdict.st-unchecked .verdict-line::before { content: ''; border: 1px dashed var(--muted); background: transparent; color: var(--muted); }
.verdict-sub { margin: 6px 0 4px; color: var(--muted); font-size: 13px; }
.checklist .check { display: flex; align-items: flex-start; gap: 12px; padding: 10px 2px; border-top: 1px solid var(--border); }
.checklist .check:first-child { border-top: 0; }
.check-dot { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 22px; height: 22px; margin-top: 1px; border-radius: 50%; font: 700 12px/1 ${SANS_STACK}; }
.check.ok .check-dot { background: color-mix(in srgb, var(--ok) 15%, transparent); color: var(--ok); }
.check.warn .check-dot, .callout .check-dot { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
.check.info .check-dot { background: color-mix(in srgb, var(--muted) 16%, transparent); color: var(--muted); }
.check-body { display: flex; flex-direction: column; min-width: 0; }
.check-t { color: var(--fg-strong); font-size: 14.5px; }
.check.warn .check-t, .check.st-differs .check-t { color: var(--differs); }
.check-s { color: var(--muted); font-size: 12.5px; }
.token-main .tiles { grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); margin: 12px 0 0; }
.list-compare { margin: 12px 0 0; }
.list-compare-h { margin: 0; color: var(--muted); font-size: 13.5px; font-weight: 600; }
.tile { border-radius: 10px; background: var(--bg); }
.tile-fig .muted { font: 400 15px/1.4 ${SANS_STACK}; }
.token-charts figure.chart { margin: 0 0 14px; padding: 0; border: 0; }
.range { display: inline-flex; gap: 2px; margin: 0 0 8px; padding: 2px; border: 1px solid var(--border); border-radius: 8px; }
.seg-btn { padding: 4px 12px; border: 0; border-radius: 6px; background: transparent; color: var(--muted); font: 600 12.5px/1.4 ${SANS_STACK}; cursor: pointer; }
.seg-btn[aria-pressed="true"] { background: color-mix(in srgb, var(--fg) 12%, transparent); color: var(--fg-strong); }
table.ev td { vertical-align: middle; }
.ev-block { white-space: nowrap; }
.pill { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.pill-mint { background: color-mix(in srgb, var(--ok) 14%, transparent); color: var(--ok); }
.pill-rh { margin-left: 6px; background: color-mix(in srgb, var(--fg) 8%, transparent); color: var(--muted); text-transform: none; letter-spacing: 0; vertical-align: 1px; }
.pill-in { background: color-mix(in srgb, var(--link) 14%, transparent); color: var(--link); }
.pill-burn { background: color-mix(in srgb, var(--down) 14%, transparent); color: var(--down); }
.pill-out { background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--accent); }
.pill-other { background: color-mix(in srgb, var(--muted) 16%, transparent); color: var(--fg); }
.addr-chip { display: inline-block; padding: 1px 7px; border-radius: 6px; background: color-mix(in srgb, var(--fg) 8%, transparent); color: var(--fg); text-decoration: none; white-space: nowrap; }
.addr-chip:hover { color: var(--link); }
details.ev-more, details.lk-more { margin-top: 12px; }
details.ev-more > summary, details.lk-more > summary { display: inline-block; padding: 8px 14px; border: 1px solid var(--border); border-radius: 8px; color: var(--fg-strong); font-weight: 600; font-size: 14px; }
.callout { display: flex; align-items: flex-start; gap: 12px; margin: 0 0 14px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; font-size: 14px; }
.callout.warn { border-color: color-mix(in srgb, var(--differs) 40%, transparent); }
.callout p { margin: 0; }
.callout strong { color: var(--fg-strong); }
.callout code { color: var(--ok); font-size: 14px; font-weight: 600; }
.look { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.lk { min-width: 0; padding: 14px 16px; border: 1px solid color-mix(in srgb, var(--differs) 35%, transparent); border-radius: 10px; background: color-mix(in srgb, var(--differs) 5%, transparent); }
.lk-h { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 12px; margin-bottom: 8px; font-size: 13px; }
.lk-h code { color: var(--fg-strong); font-size: 14px; }
table.cmp { font-size: 13px; }
table.cmp th, table.cmp td { padding: 4px 8px 4px 0; border: 0; background: transparent; vertical-align: top; }
table.cmp th { color: var(--muted); font-weight: 400; white-space: nowrap; }
table.cmp code { white-space: nowrap; }
code.addr-cmp, table.cmp code.addr-cmp { white-space: normal; overflow-wrap: anywhere; word-break: break-all; }
.lk-good { color: var(--ok); }
.lk-bad { color: var(--differs); }
.verify h2 { margin: 2px 0 8px; font-size: 26px; }
.verify .label { margin-top: 0; }
.verify-lead { max-width: 48em; margin: 0 0 18px; font-family: ${SANS_STACK}; font-size: 17px; color: var(--fg); }
.eq { display: flex; flex-direction: column; gap: 10px; margin-bottom: 10px; }
.eq-row { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr); align-items: stretch; gap: 10px; }
.term { min-width: 0; padding: 12px 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--bg); }
.term[role="button"] { cursor: pointer; }
.term.result { border-color: color-mix(in srgb, var(--ok) 40%, transparent); background: color-mix(in srgb, var(--ok) 6%, transparent); }
.term.on { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent); }
.term p { margin: 0; }
.t-l, .t-s { color: var(--muted); font-size: 12px; }
.t-f { margin: 4px 0 2px; font-family: ${SANS_STACK}; font-size: 22px; font-weight: 600; color: var(--fg-strong); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.t-f .muted { font: 400 15px/1.4 ${SANS_STACK}; }
.op { display: flex; align-items: center; justify-content: center; font-family: ${SANS_STACK}; font-size: 26px; color: var(--muted); }
.eq-note { margin: 0; color: var(--muted); font-size: 13.5px; }
.eq-sel { margin: 0 0 12px; color: var(--muted); font-size: 13.5px; }
.eq-sel b { color: var(--accent); }
.exact { margin: 14px 0 20px; padding: 12px 14px; border-radius: 10px; background: var(--bg); border: 1px solid var(--border); }
.exact p { margin: 0; overflow-wrap: anywhere; }
.vm-tabs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
.mth { display: flex; align-items: flex-start; gap: 12px; padding: 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--bg); cursor: pointer; }
.m-body { display: flex; flex-direction: column; min-width: 0; }
.m-t { font-family: ${SANS_STACK}; font-size: 17px; font-weight: 600; color: var(--fg-strong); }
.m-s { color: var(--muted); font-size: 13px; }
#vm-explorer:checked ~ .vm-tabs label[for="vm-explorer"], #vm-wallet:checked ~ .vm-tabs label[for="vm-wallet"], #vm-cli:checked ~ .vm-tabs label[for="vm-cli"] { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent); }
#vm-explorer:focus-visible ~ .vm-tabs label[for="vm-explorer"], #vm-wallet:focus-visible ~ .vm-tabs label[for="vm-wallet"], #vm-cli:focus-visible ~ .vm-tabs label[for="vm-cli"] { outline: 2px solid var(--link); outline-offset: 2px; }
.vm-body { display: grid; grid-template-columns: minmax(0, 7fr) minmax(0, 5fr); gap: 20px; align-items: start; }
.vm-panel { display: none; }
#vm-explorer:checked ~ .vm-body .vm-panel-explorer { display: block; }
#vm-wallet:checked ~ .vm-body .vm-panel-wallet { display: block; }
#vm-cli:checked ~ .vm-body .vm-panel-cli { display: block; }
.steps { margin: 0; padding: 4px 18px; border: 1px solid var(--border); border-radius: 14px; background: var(--bg); list-style: none; counter-reset: step; }
.steps > li { position: relative; padding: 14px 0 14px 42px; border-top: 1px solid var(--border); counter-increment: step; }
.steps > li:first-child { border-top: 0; }
.steps > li::before { content: counter(step); position: absolute; left: 0; top: 13px; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 50%; background: color-mix(in srgb, var(--fg) 12%, transparent); color: var(--fg-strong); font: 600 13px/1 ${SANS_STACK}; }
.st-t { display: block; color: var(--fg-strong); font-weight: 600; }
.st-s { display: block; margin-top: 2px; color: var(--muted); font-size: 13.5px; }
.cmd-tabs { display: flex; gap: 2px; margin-top: 8px; border-bottom: 1px solid var(--border); }
.cmd-tabs label, .cmd-tab { margin: 0 0 -1px; padding: 8px 12px; border-bottom: 2px solid transparent; color: var(--muted); font-size: 13px; font-weight: 600; cursor: pointer; }
.cmd-tab { display: inline-block; border-bottom-color: var(--accent); color: var(--fg-strong); cursor: default; }
#vt-cast:checked ~ .cmd-tabs label[for="vt-cast"], #vt-curl:checked ~ .cmd-tabs label[for="vt-curl"] { border-bottom-color: var(--accent); color: var(--fg-strong); }
#vt-cast:focus-visible ~ .cmd-tabs label[for="vt-cast"], #vt-curl:focus-visible ~ .cmd-tabs label[for="vt-curl"] { outline: 2px solid var(--link); outline-offset: 2px; }
#vt-cast:checked ~ .calls .cmd-curl, #vt-curl:checked ~ .calls .cmd-cast { display: none; }
#vt-cast:checked ~ .cmd-hint .hint-curl, #vt-curl:checked ~ .cmd-hint .hint-cast { display: none; }
.cmd-hint { margin: 6px 0 0; }
.calls { display: flex; flex-direction: column; gap: 10px; margin-top: 10px; }
.verify [hidden] { display: none; }
.call { min-width: 0; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
.call-h { margin: 0; padding: 8px 12px; border-bottom: 1px solid var(--border); font-size: 13px; overflow-wrap: anywhere; }
.call-h b { color: var(--fg-strong); }
.cmd .copy-btn { float: right; margin: 8px 8px 4px 10px; }
.verify pre { margin: 0; border: 0; border-radius: 0; font-size: 12.5px; white-space: pre-wrap; word-break: break-all; }
.steps .cmd { margin-top: 8px; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
.calls .cmd { border: 0; }
.expect { padding: 16px 18px; border: 1px solid var(--border); border-radius: 14px; background: var(--bg); }
.expect h3 { margin: 0 0 2px; font-size: 19px; }
.expect-list { margin: 8px 0 0; padding: 0; list-style: none; }
.expect-list li { display: flex; flex-direction: column; min-width: 0; padding: 10px 0; border-top: 1px solid var(--border); }
.expect-list li:first-child { border-top: 0; }
.r-l { color: var(--muted); font-size: 13px; }
.r-v { color: var(--fg-strong); font-size: 13.5px; overflow-wrap: anywhere; word-break: break-all; }
.r-m { color: var(--muted); font-size: 12.5px; }
.verify .read-at { margin: 16px 0 0; }
.cite-grid { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px; align-items: center; }
.cite-box { margin: 0; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg); font-family: ${SANS_STACK}; font-size: 15px; line-height: 1.6; color: var(--fg-strong); overflow-wrap: anywhere; }
.cite-actions { display: flex; flex-direction: column; gap: 8px; }`;

/** :where() keeps the body-text rule at zero specificity, so every class rule (.lead,
 * .verdict-line, .read-at, notes) still sets its own size. */
const READING_CSS = `main.reading { max-width: 760px; }
:where(main.reading) :where(p, li, blockquote) { max-width: 68ch; font-family: ${SANS_STACK}; font-size: 17.5px; line-height: 1.6; }
:where(main.reading) :where(p, li) code { font-size: 14.5px; }
main.reading h1 { font-size: 34px; }
main.reading h2 { font-size: 24px; margin-top: 32px; }`;

const TOKEN_TABLE_CSS = `#tokens .col-more { display: none; }
.row-more { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 10px; width: auto; min-width: 0; margin: 6px 0 0; font-size: 12.5px; text-align: left; white-space: normal; }
.row-more dt { color: var(--muted); }
.row-more dd { margin: 0; }`;

/** Homepage cards: the movers and the all-tokens table/heatmap. The view, mode and price
 * switches are visually hidden radios and a checkbox placed before what they control, so the
 * `:checked ~` rules below work without JavaScript and without :has(). */
const HOME_CSS = `.mv-card, .all-tokens { position: relative; }
form.check { display: flex; gap: 8px; margin: 0 0 10px; }
form.check input { flex: 1; min-width: 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--fg); font: 15px/1.4 ${MONO_STACK}; }
form.check button { min-height: 40px; padding: 0 16px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--fg-strong); font: 600 14px/1.2 ${SANS_STACK}; cursor: pointer; }
form.check input:focus-visible, form.check button:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
.mv-card h2, .all-tokens h2 { font-size: 24px; }
.mv-card .label, .all-tokens .label { margin-top: 0; }
.sw-in { position: absolute; width: 1px; height: 1px; margin: 0; opacity: 0; pointer-events: none; }
.mv-ctrls { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; }
.card-head .range { margin: 0; }
label.seg-btn { display: inline-block; }
#mv-pct:checked ~ .card-head label[for="mv-pct"], #mv-usd:checked ~ .card-head label[for="mv-usd"], #tv-table:checked ~ .card-head label[for="tv-table"], #tv-heat:checked ~ .card-head label[for="tv-heat"], #wk-largest:checked ~ .card-head label[for="wk-largest"], #wk-movers:checked ~ .card-head label[for="wk-movers"] { background: color-mix(in srgb, var(--fg) 12%, transparent); color: var(--fg-strong); }
#mv-pct:focus-visible ~ .card-head label[for="mv-pct"], #mv-usd:focus-visible ~ .card-head label[for="mv-usd"], #mv-priced:focus-visible ~ .card-head label[for="mv-priced"], #tv-table:focus-visible ~ .card-head label[for="tv-table"], #tv-heat:focus-visible ~ .card-head label[for="tv-heat"], #wk-largest:focus-visible ~ .card-head label[for="wk-largest"], #wk-movers:focus-visible ~ .card-head label[for="wk-movers"] { outline: 2px solid var(--link); outline-offset: 2px; }
.tog { display: inline-flex; align-items: center; gap: 8px; color: var(--muted); font-size: 13px; cursor: pointer; user-select: none; }
.tog::before { content: ''; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border: 1px solid var(--muted); border-radius: 4px; font: 700 11px/1 ${SANS_STACK}; }
#mv-priced:checked ~ .card-head .tog { color: var(--fg-strong); }
#mv-priced:checked ~ .card-head .tog::before { content: '✓'; content: '✓' / ''; border-color: var(--accent); color: var(--accent); }
.dist { margin: 0 0 18px; }
.dist-bar { display: flex; gap: 2px; height: 14px; border-radius: 7px; overflow: hidden; }
.dist-bar i { display: block; }
.dist-down { background: var(--down); }
.dist-flat { background: color-mix(in srgb, var(--muted) 45%, transparent); }
.dist-up { background: var(--ok); }
.dist-l { margin: 8px 0 0; font-size: 13.5px; }
.dist-x { margin: 2px 0 0; font-size: 12.5px; }
.mv-list { display: none; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 28px; }
#mv-pct:checked ~ #mv-priced:not(:checked) ~ .mv-pct-all, #mv-pct:checked ~ #mv-priced:checked ~ .mv-pct-priced, #mv-usd:checked ~ .mv-usd { display: grid; }
.mv-col { min-width: 0; }
.mv-h { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; font-size: 17px; }
.mv { display: grid; grid-template-columns: 22px minmax(0, 1.2fr) minmax(0, 1fr) 72px 84px; align-items: center; gap: 10px; padding: 8px 6px; border-top: 1px solid var(--border); border-radius: 6px; color: var(--fg); text-decoration: none; }
.mv:hover { background: color-mix(in srgb, var(--fg) 6%, transparent); color: var(--fg); }
.mv:hover .mv-tk { text-decoration: underline; }
.mv-rk { color: var(--muted); font-size: 12px; }
.mv-id { display: flex; flex-direction: column; min-width: 0; }
.mv-tk { color: var(--link); font-weight: 700; }
.mv-nm { overflow: hidden; color: var(--muted); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.mv-track { height: 8px; border-radius: 4px; background: color-mix(in srgb, var(--fg) 8%, transparent); overflow: hidden; }
.mv-fill { display: block; height: 100%; border-radius: 4px; }
.mv-fill-up { background: var(--ok); }
.mv-fill-down { background: var(--down); }
.mv-main { font-weight: 700; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.mv-side { color: var(--muted); font-size: 12px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.mv-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 16px; margin: 14px 0 0; color: var(--muted); font-size: 13px; }
.mv-note { display: none; }
#mv-pct:checked ~ #mv-priced:not(:checked) ~ .mv-foot .mv-note-pct-all, #mv-pct:checked ~ #mv-priced:checked ~ .mv-foot .mv-note-pct-priced, #mv-usd:checked ~ .mv-foot .mv-note-usd { display: inline; }
.wk-panel { display: none; }
#wk-largest:checked ~ .wk-largest, #wk-movers:checked ~ .wk-movers { display: block; }
.wk-movers > .card-head { margin-top: 4px; }
.tv-panel { display: none; }
#tv-table:checked ~ .tv-table, #tv-heat:checked ~ .tv-heat { display: block; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 12px; margin: 0 0 12px; }
#token-filter { min-width: 0; width: 18em; max-width: 100%; padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--fg); font: inherit; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chips[hidden], .tk-foot .btn[hidden] { display: none; }
.chips .chip { min-height: 30px; }
.chips .chip b { margin-left: 4px; color: var(--muted); font-weight: 600; }
.chip[aria-pressed="true"] { border-color: var(--accent); color: var(--fg-strong); }
.sort-btn { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
.sort-btn.on { color: var(--fg-strong); }
.sort-btn:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
#tokens td { vertical-align: middle; }
.col-note { font-size: 13px; }
.note-warn { color: var(--warn); }
.tk-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin: 12px 0 0; color: var(--muted); font-size: 13px; }
.tk-act { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.heat { display: flex; flex-wrap: wrap; gap: 4px; }
.heat-tile { display: flex; flex-direction: column; justify-content: space-between; min-width: 92px; max-width: 100%; min-height: 76px; padding: 10px; border-radius: 6px; text-decoration: none; font-variant-numeric: tabular-nums; --tint: var(--fg); background: color-mix(in srgb, var(--tint) var(--mix), var(--surface)); }
.heat-tile b { font-size: 15px; }
.heat-tile span { font-size: 12px; font-weight: 600; }
.heat-up { --tint: var(--ok); }
.heat-down { --tint: var(--down); }
.heat-faint { color: var(--fg-strong); --mix: calc(${HEAT_FAINT_MIN}% + ${HEAT_FAINT_MAX - HEAT_FAINT_MIN}% * var(--t)); }
.heat-strong { color: var(--heat-ink); --mix: calc(var(--heat-strong-min) + (100% - var(--heat-strong-min)) * var(--t)); }
.heat-none { --tint: var(--fg); --mix: ${HEAT_NONE_MIX}%; }
.heat-faint:hover { color: var(--fg-strong); }
.heat-strong:hover { color: var(--heat-ink); }
.heat-tile:hover, .heat-tile:focus-visible { outline: 2px solid var(--fg-strong); outline-offset: -2px; }
.heat-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin: 12px 0 0; color: var(--muted); font-size: 12px; }
.heat-grad { display: inline-block; width: 160px; max-width: 40vw; height: 8px; border-radius: 4px; background: linear-gradient(90deg, var(--down), var(--surface), var(--ok)); border: 1px solid var(--border); }
@supports not (background: color-mix(in srgb, currentColor 50%, transparent)) { .heat-tile { background: var(--surface); border: 1px solid var(--border); } .heat-tile, .heat-strong, .heat-strong:hover { color: var(--fg-strong); } .heat-up { box-shadow: inset 4px 0 0 var(--ok); } .heat-down { box-shadow: inset 4px 0 0 var(--down); } }`;

const MOBILE_CSS = `@media (max-width: 720px) {
  main { padding: 0 16px 32px; }
  footer { padding: 14px 16px 24px; }
  h1 { font-size: 34px; }
  h2 { font-size: 24px; }
  .lead { font-size: 19px; }
  .tiles, .token-main .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .tile-fig { font-size: clamp(16px, 5.2vw, 21px); overflow-wrap: normal; }
  .token-grid { grid-template-columns: minmax(0, 1fr); }
  .token-head h1.ticker { font-size: 40px; }
  .token-head { padding-bottom: 14px; }
  .hero-actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); width: 100%; }
  .hero-actions .btn { min-height: 44px; padding: 0 6px; font-size: 13.5px; }
  .card { padding: 16px; }
  .addr-full { font-size: 12px; padding: 4px 8px; }
  table.ev thead { display: none; }
  table.ev, table.ev tbody { display: block; }
  table.ev tr { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 10px 0; border-bottom: 1px solid var(--border); }
  table.ev td { padding: 0; border: 0; }
  table.ev .ev-kind { order: 0; }
  table.ev .ev-block { order: 1; flex: 1 1 auto; color: var(--muted); }
  table.ev .ev-val { order: 2; font-weight: 600; }
  table.ev .ev-from, table.ev .ev-to, table.ev .ev-tx { order: 3; font-size: 12px; }
  .look { grid-template-columns: minmax(0, 1fr); }
  .vm-tabs, .vm-body, .eq-row { grid-template-columns: minmax(0, 1fr); }
  .eq-row .op { justify-content: flex-start; padding-left: 14px; font-size: 20px; line-height: 1; }
  .steps { padding: 4px 12px; }
  .steps > li { padding-left: 0; }
  .steps > li::before { position: static; display: flex; margin: 0 0 6px; }
  .cite-grid { grid-template-columns: minmax(0, 1fr); }
  .cite-actions { flex-direction: row; flex-wrap: wrap; }
  .movers { gap: 4px 24px; }
  #tokens .col-name, #tokens .col-usd, #tokens .col-spark { display: none; }
  #tokens .col-more { display: table-cell; }
  #tokens .col-note { display: none; }
  .mv-list { grid-template-columns: minmax(0, 1fr); }
  .mv { grid-template-columns: 18px minmax(0, 1fr) auto auto; gap: 8px; }
  .mv-track { display: none; }
  .mv-card h2, .all-tokens h2 { font-size: 21px; }
  #token-filter { width: 100%; }
  .all-tokens { padding: 14px 12px; }
  #tokens th, #tokens td { padding-left: 6px; padding-right: 6px; }
  #tokens td.num .muted { white-space: normal; }
  main.reading h1 { font-size: 28px; }
  .cmp-hero h1 { font-size: 24px; }
  .cmp-tok, .cmp-issuer { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .cmp-value { text-align: left; }
  .ctl-hero h1 { font-size: 27px; }
  .eq-num { font-size: 40px; }
  .vbar { grid-template-columns: 84px minmax(0, 1fr) 64px; }
  .mx-table th, .mx-table td { padding: 8px 4px; }
  .mx-table thead th { font-size: 11.5px; }
  .mx-table th[scope="row"] { white-space: normal; }
  .ctl-events li { grid-template-columns: minmax(0, 1fr); gap: 2px; }
}`;

/** The comparison home (render/home-page.ts): the search, one stock across issuers, the issuer rows. */
const COMPARISON_CSS = `.cmp-hero { padding: 6px 0 4px; }
.cmp-hero h1 { max-width: 24em; font-size: 30px; margin: 18px 0 8px; }
.cmp-lede { max-width: 62ch; margin: 0 0 14px; color: var(--muted); }
.cmp-search { display: flex; gap: 8px; max-width: 40rem; }
.cmp-search input { flex: 1; min-width: 0; padding: 11px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--fg); font: 16px/1.3 ${SANS_STACK}; }
.cmp-search input:focus-visible { outline: 2px solid var(--link); outline-offset: 1px; }
.cmp-search button { padding: 0 18px; border: 1px solid var(--fg-strong); border-radius: 8px; background: var(--fg-strong); color: var(--bg); font: 600 15px/1 ${SANS_STACK}; cursor: pointer; }
.cmp-search button:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
.cmp-choices { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 10px 0 0; }
.cmp-choices .chip { text-decoration: none; }
.cmp-choices .chip[aria-current="page"] { border-color: var(--fg-strong); color: var(--fg-strong); font-weight: 600; }
.cmp-hint { color: var(--muted); font-size: 13px; }
.cmp-block { margin-top: 30px; }
.cmp-tokens, .cmp-issuers { display: grid; gap: 6px; }
.cmp-tok { display: grid; grid-template-columns: 8em 11em minmax(0, 1fr); gap: 12px; align-items: start; padding: 9px 12px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; }
.cmp-sym { font: 600 16px/1.3 ${SANS_STACK}; }
.cmp-iss, .cmp-who { font-size: 13px; }
.cmp-iss span, .cmp-who span { display: block; color: var(--muted); font-size: 12px; }
.cmp-issuer { display: grid; grid-template-columns: 11em minmax(0, 1fr) 8em; gap: 14px; align-items: start; padding: 10px 12px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; }
.cmp-who b { font: 600 16px/1.3 ${SANS_STACK}; color: var(--fg-strong); }
.cmp-control, .cmp-fresh { margin: 6px 0 0; color: var(--muted); font-size: 12.5px; }
.cmp-value { text-align: right; font-variant-numeric: tabular-nums; }
.cmp-note { color: var(--muted); font-size: 13px; }
.cmp-week { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.cmp-day { display: inline-block; min-width: 7em; color: var(--muted); font-variant-numeric: tabular-nums; }`;

/** The status language (render/status.ts): a glyph on its state's tint, dashed when not checked
 * yet; the proof stamp in the brand amber, which nothing else uses. */
const STATUS_CSS = `.st { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 6px; font: 600 13px/1 ${SANS_STACK}; }
.st-30 { width: 30px; height: 30px; border-radius: 8px; font-size: 18px; }
.st-44 { width: 44px; height: 44px; border-radius: 10px; font-size: 26px; }
.st.st-adds { background: var(--match-tint); color: var(--match-text); }
.st.st-differs { background: var(--differs-tint); color: var(--differs); }
.st.st-open { background: var(--open-tint); color: var(--open); }
.st.st-unchecked { border: 1px dashed var(--muted); background: transparent; color: var(--muted); }
.st-line { display: inline-flex; align-items: center; gap: 8px; font-weight: 500; }
.st-line.st-adds { color: var(--match-text); }
.st-line.st-differs { color: var(--differs); }
.st-line.st-open { color: var(--open); }
.st-line.st-unchecked { color: var(--muted); }
.proof { display: flex; align-items: center; gap: 8px; margin: 8px 0 0; color: var(--proof); font: 400 12.5px/1.4 ${MONO_STACK}; }
.proof-bars { display: inline-block; flex: none; width: 10px; height: 8px; border-top: 3px solid var(--proof); border-bottom: 3px solid var(--proof); }`;

/** The five pills (render/pills.ts): a <details> per pill; grey is dashed, open has its own colour. */
export const PILL_CSS = `.ck-strip { display: flex; flex-wrap: wrap; gap: 4px; }
.ck { display: inline-block; max-width: 100%; }
.ck > summary { display: inline-flex; align-items: center; gap: 5px; min-height: 26px; padding: 2px 9px; border: 1px solid transparent; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; list-style: none; }
.ck > summary::-webkit-details-marker { display: none; }
.ck > summary:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
.ck.st-adds > summary { background: var(--match-tint); color: var(--match-text); }
.ck.st-differs > summary { background: var(--differs-tint); color: var(--differs); }
.ck.st-open > summary { background: var(--open-tint); color: var(--open); }
.ck.st-unchecked > summary { border: 1px dashed var(--muted); color: var(--muted); }
.ck .st { width: auto; height: auto; border: 0; background: none; color: inherit; font-size: inherit; }
.ck[open] > summary { border-color: currentColor; }
.ck-detail { margin: 6px 0 4px; padding: 8px 10px; max-width: 34em; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; font-size: 13px; white-space: normal; }
.ck-detail p { margin: 0 0 6px; }
.ck-items { margin: 0 0 6px; padding-left: 18px; }
.ck-item.st-differs .ck-word { color: var(--differs); }
.ck-item.st-open .ck-word { color: var(--open); }
.ck-txs a { overflow-wrap: anywhere; }
.ck-did { margin: 4px 0 0; padding-left: 16px; color: var(--muted); }
.ck-basis, .ck-asof { color: var(--muted); }
.ck-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12.5px; color: var(--muted); }
.ck-key { display: inline-flex; align-items: center; gap: 6px; }`;

/** The five questions: rosette, answer cells, legend, events, bars, issuer block (render/control.ts). */
const CONTROL_CSS = `.rose { flex: none; }
.rose path { stroke: var(--bg); stroke-width: 3; }
.rose-ring { fill: none; stroke: var(--notread); stroke-width: 1.5; }
@media (hover: hover) { .rose:hover path { opacity: .3; } .rose:hover path:hover { opacity: 1; } }
.cm { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 14px; height: 14px; }
.cm-diamond::before { content: ''; width: 9px; height: 9px; background: var(--match); transform: rotate(45deg); }
.cm-dot::before { content: ''; width: 10px; height: 10px; border-radius: 50%; background: var(--onekey); }
.cm-ring::before { content: ''; box-sizing: border-box; width: 10px; height: 10px; border: 2px solid var(--notread); border-radius: 50%; }
.cm-open, .cm-differs { width: 20px; height: 20px; }
.ans { font-size: 13.5px; line-height: 1.45; }
.ans > summary { display: inline-flex; align-items: center; gap: 7px; min-height: 28px; color: var(--ink); list-style: none; cursor: pointer; }
.ans > summary::-webkit-details-marker { display: none; }
.ans > summary:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; border-radius: 4px; }
.ans-short { text-decoration: underline dotted var(--muted); text-underline-offset: 3px; white-space: nowrap; }
div.ans { display: inline-flex; align-items: center; gap: 7px; color: var(--muted); }
div.ans .ans-short { text-decoration: none; }
.ans-body { max-width: 34em; margin: 6px 0 4px; padding: 8px 10px; background: var(--surface); border: 1px solid var(--line); border-radius: 8px; color: var(--text-2); white-space: normal; }
.ans-body p { margin: 0 0 4px; }
.ans-src { color: var(--muted); font-size: 12.5px; }
.ans-uses { margin: 6px 0; padding-left: 18px; }
.ans-uses li { margin: 0 0 6px; }
.ans-uses .proof { margin: 2px 0 0; }
.ans-more > summary { color: var(--link); cursor: pointer; }
p.ans-more { margin: 4px 0 0; }
/* A reading page's summary: the lead, set apart from the sections it links. */
.in-short { margin: 0 0 24px; padding: 12px 16px; border-left: 3px solid var(--link); border-radius: 0 8px 8px 0; background: var(--surface); font-size: 16.5px; line-height: 1.6; }
.tok-links { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 10px; margin: 12px 0 0; }
.tok-link { display: flex; flex-direction: column; gap: 3px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--fg); text-decoration: none; }
.tok-link b { color: var(--link); font-size: 15px; }
.tok-link b::after { content: ' →'; content: ' →' / ''; }
.tok-link span { color: var(--muted); font-size: 13px; }
.tok-link:hover { border-color: var(--link); }
.tok-link:hover b { text-decoration: underline; }
.tok-link:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
/* An answer's sentence opens its evidence: the label reads as the link, the sentence stays text-coloured. */
.ans-link { color: inherit; text-decoration: none; }
.ans-link b { color: var(--link); }
.ans-link:hover, .ans-link:focus-visible { text-decoration: underline; }
.ans-more ul { margin: 4px 0 0; padding-left: 18px; max-height: 18em; overflow-y: auto; }
.blocked-list { padding-left: 18px; }
.blocked-list li { margin: 6px 0; }
.blocked-list .mono { overflow-wrap: anywhere; }
@media (pointer: coarse) { .ans > summary, .ck > summary, .version details > summary { min-height: 44px; } }
.ctl-legend { display: flex; flex-wrap: wrap; gap: 8px 22px; margin: 10px 0 0; font-size: 13px; color: var(--muted); }
.ctl-legend > span { display: inline-flex; gap: 6px; align-items: center; }
.ctl-hero { padding: 28px 0 0; }
.ctl-hero h1 { margin: 0 0 10px; font-size: 34px; letter-spacing: -0.02em; }
.ctl-lede { max-width: 820px; margin: 0 0 6px; font-size: 17px; line-height: 1.55; color: var(--fg); }
#issuers > h2, #events > h2 { margin: 36px 0 10px; }
.ctl-events { list-style: none; margin: 0; padding: 0; }
.ctl-events li { display: grid; grid-template-columns: 110px 190px minmax(0, 1fr); gap: 14px; padding: 11px 0; border-bottom: 1px solid var(--border); font-size: 14px; }
.ctl-day { color: var(--muted); font-variant-numeric: tabular-nums; }
.ctl-tag { display: inline-flex; align-items: center; gap: 5px; margin-left: 6px; font-size: 13px; font-weight: 500; }
.ctl-tag.st-differs { color: var(--differs); }
.ctl-tag.st-open { color: var(--open); }
.ctl-txs { display: block; margin-top: 2px; font-size: 12.5px; }
.ctl-txs a { margin-right: 8px; font-variant-numeric: tabular-nums; }
.ctl-issuer { margin: 24px 0 20px; padding: 20px; border: 1px solid var(--border); border-radius: 14px; background: var(--bg); }
.ctl-ihead { display: flex; gap: 16px; align-items: center; }
.ctl-ihead h1 { margin: 0; font-size: 28px; }
.ctl-ihead p { margin: 2px 0 0; }
.ctl-qs { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 0 24px; margin-top: 14px; }
#how-we-know { margin-top: 18px; }
#how-we-know h3 { margin-bottom: 6px; }
details.how-full { border-top: 1px solid var(--line); padding: 8px 0; }
details.how-full:last-of-type { border-bottom: 1px solid var(--line); }
details.how-full > summary { cursor: pointer; font-weight: 600; }
details.how-full .ans-body { max-width: 72em; }
.ctl-q { padding: 10px 0; border-bottom: 1px solid var(--border); }
.ctl-q h3 { margin: 0 0 4px; font-size: 12.5px; font-weight: 500; letter-spacing: 0; color: var(--muted); }
.ctl-issuer > h2 { margin: 22px 0 8px; font-size: 18px; }
.ctl-power { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.ctl-power th, .ctl-power td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; }
.ctl-power th { font-weight: 500; color: var(--muted); font-size: 12.5px; }`;

/** The home page (render/control-home.ts): title and search, figures and value bars, issuer cards,
 * this week. The equation's numerals stay for the stock page's supply line (.sup-eq). */
const HOME_V2_CSS = `.home-hero { padding: 4px 0 8px; }
.home-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px 24px; margin: 0 0 12px; }
.home-top h1 { margin: 0; }
.home-search { display: flex; flex: 1 1 300px; gap: 8px; max-width: 460px; }
.home-search input { flex: 1; min-width: 0; min-height: 44px; padding: 0 14px; border: 1.5px solid var(--ink); border-radius: 10px; background: var(--surface); color: var(--ink); font: 15px/1.3 ${SANS_STACK}; }
.home-search button { min-height: 44px; padding: 0 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: var(--ink); font: 600 14px/1 ${SANS_STACK}; cursor: pointer; }
.eq-term { display: flex; flex-direction: column; min-width: 0; }
.eq-num { color: var(--ink); font: 600 58px/1 ${SERIF_STACK}; font-variant-numeric: tabular-nums lining-nums; }
.eq-cap { margin-top: 6px; color: var(--text-2); font-size: 15px; }
.figures .tiles { margin: 8px 0 0; }
.small-h { margin: 22px 0 8px; color: var(--muted); font: 500 14px/1.3 ${SANS_STACK}; }
.vbars { display: grid; gap: 7px; max-width: 640px; margin: 0 0 8px; padding: 0; list-style: none; }
.vbar { display: grid; grid-template-columns: 112px minmax(0, 1fr) 72px; align-items: center; gap: 10px; font-size: 14px; }
.vbar-track { height: 10px; overflow: hidden; border-radius: 4px; background: var(--line); }
.vbar-fill { display: block; height: 100%; border-radius: 4px; background: var(--ink); opacity: .75; }
.vbar-val { text-align: right; font-variant-numeric: tabular-nums; }
.iss-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: 12px; margin: 8px 0 10px; }
.iss-card { display: flex; flex-direction: column; gap: 9px; min-width: 0; padding: 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg); font-size: 14px; }
.card-head { display: flex; align-items: center; gap: 10px; }
.card-head .mono-badge { width: 30px; height: 30px; font-size: 14px; }
.card-id { flex: 1; min-width: 0; }
.card-id h3 { margin: 0; font-size: 16px; }
.card-id small { display: block; color: var(--muted); font-size: 12.5px; }
.card-val { font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.card-answers { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.card-answers li, .card-supply { display: flex; align-items: baseline; gap: 8px; margin: 0; }
.iss-card .proof, .iss-card .card-sol { margin: 0; }
.ctl-events.week li { grid-template-columns: 110px minmax(0, 1fr); }
.ctl-events.ev li { grid-template-columns: 24px minmax(0, 1fr); gap: 10px; }
.ctl-events.ev p { margin: 0; }
.top-stocks { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); gap: 0 24px; margin: 4px 0 8px; padding: 0; list-style: none; }
.top-stocks li { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 9px 0; border-bottom: 1px solid var(--line); font-size: 14px; }
.top-stocks li > a { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.top-iss { display: inline-flex; gap: 3px; }
.top-iss .mono-badge, .mx-table .mono-badge { width: 20px; height: 20px; font-size: 11px; }
.mx-radio { position: absolute; width: 1px; height: 1px; opacity: 0; }
.mx-tabs { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 10px; }
.mx-tabs label { display: inline-flex; align-items: center; min-height: 36px; padding: 0 14px; border: 1px solid var(--line); border-radius: 18px; background: var(--bg); color: var(--ink); font-size: 13.5px; cursor: pointer; }
.mx-panel { display: none; }
${[0, 1, 2, 3, 4].map((i) => `#mx-${i}:checked ~ #mxp-${i} { display: block; }\n#mx-${i}:checked ~ .mx-tabs label[for="mx-${i}"] { border-color: var(--ink); background: var(--ink); color: var(--bg); }\n#mx-${i}:focus-visible ~ .mx-tabs label[for="mx-${i}"] { outline: 2px solid var(--link); outline-offset: 2px; }`).join('\n')}
.mx-table { min-width: 320px; border-collapse: collapse; }
.mx-table th, .mx-table td { padding: 8px 12px; border-bottom: 1px solid var(--line); text-align: center; }
.mx-table th[scope="row"] { color: var(--muted); font-weight: 500; text-align: left; white-space: nowrap; }
.mx-table thead th { font-size: 12.5px; font-weight: 600; white-space: nowrap; }
.mx-table thead th a { display: block; margin-top: 3px; }`;

/** The stock page's top block (render/stock-top.ts): issuer cards that stack on a phone, the short grid. */
const STOCK_CSS = `.crumbs { margin: 0 0 6px; font-size: 14px; }
.versions { margin: 6px 0 10px; padding: 0; list-style: none; }
.version { display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 14px 0; border-bottom: 1px solid var(--line); }
.version p { margin: 0; }
.version .proof { margin: 0; }
.holder-line { color: var(--text-2); font-size: 13.5px; }
.stock-top .ct-head { margin: 6px 0 0; }
.stock-top .ct-row, .iss-tiles .ct-row { max-width: 460px; }
.ct-heads { display: grid; grid-template-columns: minmax(0, 1fr); }
.ct-heads > .ct-head + .ct-head { display: none; }
.fold { margin: 12px 0; border: 1px solid var(--line); border-radius: 12px; background: var(--bg); }
.fold > summary.fold-h { display: flex; align-items: center; min-height: 48px; padding: 0 16px; color: var(--ink); font: 600 17px/1.3 ${SERIF_STACK}; cursor: pointer; }
.fold > summary.fold-h:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
.fold[open] > summary.fold-h { border-bottom: 1px solid var(--line); }
.fold > summary.fold-h::after { content: '▸'; content: '▸' / ''; margin-left: auto; padding-left: 12px; color: var(--muted); font-weight: 400; }
.fold[open] > summary.fold-h::after { content: '▾'; content: '▾' / ''; }
.fold > .fold-body { padding: 4px 16px 6px; }
.fold > summary.fold-h::-webkit-details-marker { display: none; }
.fold > .card, .fold > section { margin: 0; border: 0; border-radius: 0 0 12px 12px; }
.cb-detail { margin: 0 0 8px; padding-left: 18px; }
.cb-detail li { margin: 4px 0; }
.crumbs a { color: var(--muted); }
.stock-top h1 { margin: 0; }
.stock-id { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; margin: 8px 0 0; color: var(--muted); font-size: 14px; }
.stock-id .tk { color: var(--ink); font: 600 18px/1.2 ${SANS_STACK}; }
.stock-lede { margin: 10px 0 0; color: var(--text-2); font-size: 17px; }
#versions { margin-top: 28px; }
.sc-head { display: flex; gap: 10px; align-items: flex-start; }
.sc-head .mono-badge { width: 32px; height: 32px; font-size: 14px; }
${Object.keys(ISSUER_MARKS).map((id) => `.mono-badge.mono-${id} { border-color: transparent; background: var(--mono-${id}); color: var(--mono-${id}-ink); }`).join('\n')}
:root[data-theme="dark"] .mono-badge.mono-ondo { border-color: var(--line); }
.sc-sym, .sc-chains { color: var(--muted); }
.sc-chains { font-size: 13px; }
.sc-addr { font-size: 12.5px; overflow-wrap: anywhere; word-break: break-all; }
.sc-list { margin: 4px 0; padding-left: 16px; }
#control { margin-top: 32px; }
.sc-lookalikes { margin: 18px 0 0; }
.rh-token { margin-top: 40px; border-top: 1px solid var(--line); }
.rh-token h2 { margin: 24px 0 10px; }
.sup-eq { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 22px; margin: 22px 0 0; }
.sup-eq .eq-num { font-size: 44px; }
.sup-eq > .st { align-self: flex-start; }
.lists th[scope="col"] .muted { display: block; font-weight: 400; font-size: 11.5px; }
.lists th[scope="row"] { font-weight: 600; white-space: nowrap; }
.lists th[scope="row"] > span { color: var(--muted); }
.lists td { white-space: nowrap; }
.lists td:empty::after { content: '—'; color: var(--muted); }
.more-chips { display: inline-block; }
.more-chips summary { display: inline-block; padding: 4px 8px; cursor: pointer; color: var(--muted); font-size: 13px; }
.lists-tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 8px 0; }
.lists-tools input { min-width: 0; padding: 7px 9px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--fg); font: inherit; }
.sc-source { color: var(--muted); font-size: 12.5px; }`;

/** The five small control tiles (render/control-tiles.ts): one row of equal columns, a light fill of
 * the mark's own token, the sign centred; a grey tile has a dashed border. */
const CONTROL_TILES_CSS = `.ct-row { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 4px; }
.ct-head span { color: var(--muted); font-size: 11px; line-height: 1.25; text-align: center; }
.ct { display: flex; align-items: center; justify-content: center; min-height: 28px; border: 1px solid; border-radius: 7px; }
${(['match', 'onekey', 'open', 'differs'] as const).map((t) => `.ct-${t} { background: color-mix(in srgb, var(--${t}) 18%, var(--bg)); border-color: color-mix(in srgb, var(--${t}) 55%, var(--bg)); }`).join('\n')}
.ct-grey { background: var(--bg); border-color: var(--line); border-style: dashed; }
.ct-why { margin: 6px 0 0; font-size: 13px; }
.ct-why summary { color: var(--link); cursor: pointer; }
.ct-why ul { margin: 6px 0 0; padding-left: 18px; }
.ct-why li { margin: 3px 0; }
.ct-large { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; margin: 8px 0 14px; }
.ctg { display: flex; flex-direction: column; align-items: center; justify-content: space-between; gap: 4px; min-height: 76px; padding: 8px 4px; border: 1px solid; border-radius: 9px; text-align: center; }
.ctg-q { color: var(--muted); font-size: 11.5px; line-height: 1.2; }
.ctg-a { font-size: 12.5px; font-weight: 600; line-height: 1.2; }
.ctg.ct-grey { border-style: dashed; }
${(['match', 'onekey', 'open', 'differs'] as const).map((t) => `.ctg.ct-${t}, .hchip.ct-${t} { background: color-mix(in srgb, var(--${t}) 18%, var(--bg)); border-color: color-mix(in srgb, var(--${t}) 55%, var(--bg)); }`).join('\n')}
.hchip.ct-grey { background: var(--bg); border-color: var(--line); border-style: dashed; }
.holder-cards { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin: 8px 0 16px; padding: 0; list-style: none; }
.hcard { min-width: 0; padding: 12px 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); }
.hcard-multi { border-width: 2px; }
.hcard-t { margin: 0 0 6px; font-weight: 600; }
.hchips { display: flex; flex-wrap: wrap; gap: 4px; margin: 0 0 6px; }
.hchip { display: inline-block; padding: 1px 9px; border: 1px solid; border-radius: 12px; font-size: 12px; font-weight: 600; }
.hcard-addrs { margin: 0; padding: 0; list-style: none; font-size: 13px; overflow-wrap: anywhere; }
.hcard-addrs li { margin: 3px 0; }
.tok-chains { margin: 4px 0 8px; padding-left: 18px; }`;

export const PAGE_CSS = [themeCss(), FONT_CSS, BASE_CSS, FRAME_CSS, COMPONENT_CSS, CHART_CSS, TOKEN_PAGE_CSS, READING_CSS, TOKEN_TABLE_CSS, HOME_CSS, COMPARISON_CSS, HOME_V2_CSS, STATUS_CSS, PILL_CSS, CONTROL_CSS, STOCK_CSS, CONTROL_TILES_CSS, MOBILE_CSS].join('\n');

/** Where every page links PAGE_CSS from (index.ts serves it). The name changes with any edit to the
 * sheet, so the file is cached for a year and a page never gets yesterday's sheet. */
export const PAGE_CSS_HREF = `/css/page-${fnv1a(PAGE_CSS)}.css`;
