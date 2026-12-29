/** The site's two pages and its not-found page: one shell, one small inline style sheet, no script. */
import { FINDINGS_MD, METHODOLOGY_MD } from './docs.gen.js';
import { escapeHtml } from './html.js';
import { renderMarkdown } from './markdown.js';
import type { Status } from './status.js';

export const CONTACT_EMAIL = 'hello@pegproof.com';
export const SOURCE_URL = 'https://github.com/xplowdie/pegproof';

/** Inline in every page; its url()s are the font files under public/fonts (test/site-fonts.test.ts).
 * The palette is intaglio printing: share-certificate green ink, the red of a certificate's serial number. */
export const PAGE_CSS = `@font-face { font-family: 'Source Serif 4'; src: url(/fonts/source-serif-4-v15-latin.woff2) format('woff2'); font-weight: 400 700; font-display: swap; }
@font-face { font-family: 'IBM Plex Mono'; src: url(/fonts/ibm-plex-mono-v23-latin.woff2) format('woff2'); font-display: swap; }
:root { --paper: #f4f6f1; --ink: #14241d; --muted: #526158; --rule: #cbd5cd; --green: #1e6a4b; --red: #b0242b; --rings: 0.16; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --paper: #0e1512; --ink: #dde6e0; --muted: #93a39a; --rule: #26332c; --green: #7fc6a2; --red: #ff8077; --rings: 0.11; } }
* { box-sizing: border-box; }
body { margin: 0; overflow-x: clip; background: var(--paper); color: var(--ink); font: 400 1.0625rem/1.65 'Source Serif 4', Georgia, 'Times New Roman', serif; font-optical-sizing: auto; -webkit-text-size-adjust: 100%; }
header, main, footer { max-width: 60rem; margin: 0 auto; padding: 0 1.25rem; }
/* Linked addresses are 42 characters with no break point; on a narrow phone they wrap rather than push the page sideways. */
main { overflow-wrap: break-word; }
header { padding-top: 1.75rem; display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 0.5rem 1.5rem; }
.brand { font-weight: 600; font-size: 1.375rem; color: var(--ink); text-decoration: none; }
nav { display: flex; gap: 1.25rem; }
nav a { color: var(--muted); text-decoration: none; }
nav a:hover, nav a[aria-current="page"] { color: var(--ink); text-decoration: underline; }
a { color: var(--green); text-decoration-thickness: 1px; text-underline-offset: 0.18em; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 2px solid var(--red); outline-offset: 3px; }
h1, h2, h3 { font-weight: 600; line-height: 1.2; }
h1 { font-size: clamp(2.125rem, 1.4rem + 2.9vw, 3.125rem); line-height: 1.08; max-width: 18ch; margin: 0 0 1rem; }
h2 { font-size: 1.5rem; margin: 3.5rem 0 1.25rem; }
h3 { font-size: 1.25rem; line-height: 1.3; margin: 2rem 0 0.75rem; }
p, ul, ol { margin: 0 0 1rem; }
h1, h2, h3, .index { text-wrap: pretty; }
ul, ol { padding-left: 1.25rem; }
li { margin: 0.3rem 0; }
li::marker { color: var(--muted); }
code { font-family: 'IBM Plex Mono', ui-monospace, Menlo, Consolas, monospace; font-size: 0.86em; overflow-wrap: anywhere; }
/* The hero's rosette: fine concentric rings, as on a share certificate and on a radar screen. */
.hero { position: relative; isolation: isolate; padding: 2.75rem 0 0.5rem; }
.hero::before { content: ''; position: absolute; z-index: -1; top: -4.5rem; right: 0; width: 26rem; max-width: 100%; height: 26rem; opacity: var(--rings); pointer-events: none;
  background: repeating-radial-gradient(circle at 50% 50%, transparent 0 8px, var(--green) 8px 9px);
  -webkit-mask-image: radial-gradient(circle at 50% 50%, #000 3rem, transparent 13rem); mask-image: radial-gradient(circle at 50% 50%, #000 3rem, transparent 13rem); }
.lede { font-size: 1.1875rem; max-width: 36rem; }
/* Key and text: the date beside its finding. */
.finding, .index a { display: grid; grid-template-columns: 7.5rem minmax(0, 1fr); column-gap: 2rem; }
/* The register: every finding on one screen, each line a link to its entry. */
.index { list-style: none; margin: 1.75rem 0 0; padding: 0; border-top: 2px solid var(--ink); }
.index li { margin: 0; border-bottom: 1px solid var(--rule); }
.index a { padding: 0.6rem 0; color: var(--ink); text-decoration: none; line-height: 1.4; }
.index a:hover .title { text-decoration: underline; text-decoration-color: var(--green); }
.where { display: block; color: var(--muted); font-size: 0.9375rem; font-weight: 400; line-height: 1.4; }
.title { display: block; }
.title::first-letter { text-transform: uppercase; }
.runs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1.5rem 2.5rem; margin: 0; font-size: 0.9375rem; line-height: 1.55; }
.runs dt { font-weight: 600; font-size: 1.0625rem; margin-bottom: 0.25rem; }
.runs dd { margin: 0; }
.runs time { white-space: nowrap; }
.intro { max-width: 40rem; }
.finding { margin: 2.5rem 0 0; padding-top: 1.5rem; border-top: 1px solid var(--rule); scroll-margin-top: 0.5rem; }
.finding h3 { margin-top: 0; font-size: 1.4375rem; line-height: 1.25; max-width: 34rem; }
.finding h3 .where { margin-bottom: 0.2rem; }
.entry > p, .entry > ul, .entry > ol, .entry > .fold { max-width: 40rem; }
/* An entry that ends with a list ends with its evidence: the links to re-check it. */
.entry > ul:last-child { border-left: 2px solid var(--green); padding-left: 1.75rem; font-size: 0.9375rem; line-height: 1.55; margin-top: 1.25rem; }
.serial { font-family: 'IBM Plex Mono', ui-monospace, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; color: var(--red); text-decoration: none; line-height: 1.4; }
.finding .serial { position: sticky; top: 1rem; align-self: start; }
a.serial:hover { text-decoration: underline; }
.doc { max-width: 42rem; padding-top: 2.5rem; }
.table-scroll { overflow-x: auto; margin: 0 0 1rem; }
table { border-collapse: collapse; font-size: 0.9375rem; line-height: 1.5; min-width: 100%; }
th { border-bottom-color: var(--ink); }
.num { white-space: nowrap; font-variant-numeric: tabular-nums lining-nums; }
th, td { text-align: left; vertical-align: top; padding: 0.45rem 1.25rem 0.45rem 0; border-bottom: 1px solid var(--rule); }
.fold { margin: 0 0 1rem; }
.fold-h { cursor: pointer; font-weight: 600; }
.fold-h::marker { color: var(--green); }
.fold-body { padding: 0.5rem 0 0 1.25rem; }
footer { margin-top: 4.5rem; padding-bottom: 2.5rem; color: var(--muted); font-size: 0.9375rem; }
footer p { max-width: 40rem; margin: 0; padding-top: 1.25rem; border-top: 1px solid var(--rule); }
@media (max-width: 40rem) {
  .finding, .index a, .runs { grid-template-columns: minmax(0, 1fr); }
  .finding .serial { position: static; }
  .index a { grid-template-columns: max-content minmax(0, 1fr); column-gap: 0.75rem; align-items: baseline; }
  .index a > span { display: contents; }
  .index .title { grid-column: 1 / -1; }
  .hero { padding-top: 1.75rem; }
  .hero::before { right: -13rem; top: -11rem; max-width: none; }
  table { font-size: 0.8125rem; line-height: 1.4; }
  th, td { padding-right: 0.6rem; }
  .num { white-space: normal; }
}`;

type Page = 'findings' | 'methodology' | null;

function shell(title: string, body: string, current: Page): string {
  const link = (page: Page, href: string, label: string) =>
    `<a href="${href}"${page !== null && page === current ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="pegproof reads tokenized stocks on-chain and publishes what it finds, with the transactions behind each finding.">
<link rel="icon" href="/favicon.ico">
<style>${PAGE_CSS}</style>
</head>
<body>
<header><a class="brand" href="/">pegproof</a><nav aria-label="Site">${link('findings', '/', 'Findings')}${link('methodology', '/methodology', 'Methodology')}${link(null, SOURCE_URL, 'Source')}</nav></header>
<main>
${body}
</main>
<footer>
<p>pegproof has no token, takes no payments and gives no financial advice. Contact: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>. On X: <a href="https://x.com/pegproof">@pegproof</a>. The code is open source: <a href="${SOURCE_URL}">${SOURCE_URL.replace('https://', '')}</a>.</p>
</footer>
</body>
</html>
`;
}

const n = (x: number) => x.toLocaleString('en-US');
/** The workers write ISO times; anything else in the column reads as unknown rather than reaching the HTML. */
const when = (iso: string | null) =>
  iso && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(iso)
    ? `<time datetime="${escapeHtml(iso)}">${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC</time>`
    : 'unknown';

/** One [chain, sentence] pair per running check; a source that cannot be read says so in its own row. */
function statusRows(s: Status): [string, string][] {
  const rh = s.robinhood;
  const base = s.base;
  const sol = s.solana;
  const down = 'Its database is not readable right now.';
  return [
    [
      'Robinhood Chain',
      rh
        ? `${n(rh.matched)} of ${n(rh.tokens)} Robinhood Stock Tokens have a supply equal to their full mint and burn history${rh.mismatched > 0 ? `; ${n(rh.mismatched)} ${rh.mismatched === 1 ? 'does' : 'do'} not` : ''}${rh.unchecked > 0 ? `; ${n(rh.unchecked)} ${rh.unchecked === 1 ? 'was' : 'were'} not compared in the last check` : ''}. Checked hourly, last at ${when(rh.checkedAt)}. Events read every 10 minutes${rh.block !== null ? `, up to block ${n(rh.block)} at ${when(rh.blockAt)}` : ''}.`
        : down,
    ],
    [
      'Base',
      base
        ? `${n(base.tokens)} Coinbase B20 tokens. Supply, mints, seizures, pauses and roles read every 10 minutes${base.block !== null ? `, up to block ${n(base.block)} at ${when(base.blockAt)}` : ''}.`
        : down,
    ],
    [
      'Solana',
      sol
        ? `${n(sol.xstocks)} xStocks and ${n(sol.ondo)} Ondo mints. Their powers are read every 10 minutes, and the keys that hold them are watched every minute. Last read ${when(sol.readAt)}.`
        : down,
    ],
  ];
}

const DATED = /^<h3 id="([a-z0-9-]+)">(\d{4}-\d{2}-\d{2}): (.*)<\/h3>\n?([\s\S]*)$/;

/** A finding's heading reads "where, what happened": the chain goes on its own line above the event. */
function headline(title: string): string {
  const comma = title.indexOf(', ');
  return comma < 0 ? title : `<span class="where">${title.slice(0, comma)}</span><span class="title">${title.slice(comma + 2)}</span>`;
}

/** One line per dated finding, linking to its entry on the same page. */
export function asIndex(html: string): string {
  const rows = html
    .split(/(?=<h3 id=")/)
    .map((part) => DATED.exec(part))
    .filter((m) => m !== null)
    .map(([, id, date, title]) => `<li><a href="#${id}"><time class="serial" datetime="${date}">${date}</time><span>${headline(title!)}</span></a></li>`);
  return `<ol class="index">\n${rows.join('\n')}\n</ol>`;
}

/** Each dated finding becomes an article keyed by its date, which links to the finding itself; FINDINGS.md
 * keeps the date in the heading because GitHub renders the same file. */
export function asJournal(html: string): string {
  return html
    .split(/(?=<h3 id=")/)
    .map((part) => {
      const m = DATED.exec(part);
      if (!m) return part;
      const [, id, date, title, body] = m;
      return `<article class="finding" id="${id}"><a class="serial" href="#${id}"><time datetime="${date}">${date}</time></a><div class="entry"><h3>${headline(title!)}</h3>\n${body!.trimEnd()}</div></article>\n`;
    })
    .join('');
}

/** FINDINGS.md one level down, so the page keeps a single h1; its opening paragraph sits in the text column. */
const FINDINGS_BODY = renderMarkdown(FINDINGS_MD.replace(/^(#{1,2}) /gm, '#$1 '));
const FINDINGS_INDEX = asIndex(FINDINGS_BODY);
const FINDINGS_HTML = asJournal(FINDINGS_BODY).replace(
  /(<h2 id="findings">Findings<\/h2>\n)<p>/,
  '$1<p class="intro">'
);
const METHODOLOGY_HTML = renderMarkdown(METHODOLOGY_MD);

export function renderHome(status: Status): string {
  const rows = statusRows(status)
    .map(([chain, text]) => `<div><dt>${chain}</dt><dd>${text}</dd></div>`)
    .join('\n');
  return shell(
    'pegproof: on-chain findings on tokenized stocks',
    `<section class="hero">
<h1>On-chain findings on tokenized stocks</h1>
<p class="lede">pegproof reads tokenized stocks on Robinhood Chain, Base and Solana, and publishes what it finds with the transactions behind it, so anyone can check a finding without trusting pegproof. How the reading works: <a href="/methodology">methodology</a>.</p>
${FINDINGS_INDEX}
</section>
<h2 id="what-runs-now">What runs now</h2>
<dl class="runs">
${rows}
</dl>
${FINDINGS_HTML}`,
    'findings'
  );
}

export function renderMethodology(): string {
  return shell('pegproof: methodology', `<div class="doc">\n${METHODOLOGY_HTML}\n</div>`, 'methodology');
}

export function renderNotFound(): string {
  return shell(
    'pegproof: not found',
    `<div class="doc">\n<h1>Not found</h1>\n<p>Nothing is here. The findings are on the <a href="/">home page</a>.</p>\n</div>`,
    null
  );
}
