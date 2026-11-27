/**
 * The colour tokens every page uses, in one table: the page CSS is generated from it and the
 * contrast test reads it, so no colour can change without that test seeing it. Light is the
 * default; dark applies only when the visitor chose it with the toggle, kept in localStorage.
 *
 * Dependency-free: the plain-node test suite imports this module to run the two scripts below.
 */
export type ThemeName = 'dark' | 'light';

/** The redesign's names (spec 2026-11-17), in the spec's order. */
export const SPEC_TOKENS = [
  'bg', 'surface', 'sidebar', 'ink', 'text-2', 'muted', 'line', 'brand', 'proof', 'link', 'match', 'match-tint', 'match-text',
  'differs', 'differs-tint', 'open', 'open-tint', 'onekey', 'notread', 'rosette',
] as const;
export type SpecToken = (typeof SPEC_TOKENS)[number];

/** Names the older page CSS still uses; each carries its spec counterpart's value until the pages
 * that use it are restyled. Kept as literal values, not var() references, so the contrast tests
 * and the chart script (getComputedStyle) read real colours. */
export const LEGACY = {
  fg: 'text-2',
  'fg-strong': 'ink',
  border: 'line',
  accent: 'link',
  ok: 'match',
  warn: 'onekey',
  down: 'differs',
  'open-bg': 'open-tint',
} as const satisfies Record<string, SpecToken>;
export type LegacyToken = keyof typeof LEGACY;

export type ThemeTokens = Record<SpecToken | LegacyToken, string>;

function withLegacy(t: Record<SpecToken, string>): ThemeTokens {
  const legacy = Object.fromEntries(Object.entries(LEGACY).map(([old, now]) => [old, t[now]])) as Record<LegacyToken, string>;
  return { ...t, ...legacy };
}

export const THEME: Record<ThemeName, ThemeTokens> = {
  light: withLegacy({
    bg: '#ffffff',
    surface: '#f7f8fa',
    sidebar: '#fafafb',
    ink: '#15171c',
    'text-2': '#3b4048',
    muted: '#5b606b',
    line: '#e4e6ea',
    brand: '#8a3b12',
    proof: '#7a2a68',
    link: '#1f4fbf',
    match: '#1f7a4d',
    'match-tint': '#e7f4ec',
    'match-text': '#165c3a',
    differs: '#a4471c',
    'differs-tint': '#fbefe8',
    open: '#5b4bc4',
    'open-tint': '#f2f0fc',
    // The spec's #a8620c is 4.47:1 on surface; this is the nearest value that reaches 4.5:1.
    onekey: '#a6610c',
    notread: '#8a909c',
    rosette: '#dfe2e7',
  }),
  dark: withLegacy({
    bg: '#0e1320',
    surface: '#151c2b',
    sidebar: '#111827',
    ink: '#e6eaf2',
    'text-2': '#c9cfdb',
    muted: '#9aa4b8',
    line: '#222a3c',
    brand: '#e0a96d',
    proof: '#e897bf',
    link: '#8fb4ff',
    match: '#4cc38a',
    'match-tint': '#182f31',
    'match-text': '#4cc38a',
    differs: '#f08a5d',
    'differs-tint': '#32262a',
    open: '#a99cff',
    'open-tint': '#272944',
    onekey: '#e8b04b',
    // The spec's #5a6680 is 2.96:1 on surface; a mark needs 3:1.
    notread: '#5f6b86',
    rosette: '#3a4458',
  }),
};

/** Tokens used as a text colour: each must reach 4.5:1 on every background. */
export const TEXT_TOKENS = ['ink', 'text-2', 'muted', 'proof', 'link', 'match', 'match-text', 'differs', 'open', 'onekey', 'fg', 'fg-strong', 'accent', 'ok', 'warn', 'down'] as const;
/** Tokens drawn as marks (rings, dots, outlines): 3:1 on the page and on panels. */
export const NON_TEXT_TOKENS = ['brand', 'notread', 'match', 'differs', 'open', 'onekey'] as const;
export const BACKGROUND_TOKENS = ['bg', 'surface', 'sidebar'] as const;

/** Heatmap tiles are tinted with --ok or --down over --surface. A tile whose tint is at most
 * HEAT_FAINT_MAX percent carries --fg-strong text; a strong one, from `heat-strong-min` up to the
 * full colour, carries `heat-ink`. There is a gap between the two ranges: in between, neither text
 * colour reaches 4.5:1 in the dark theme. Light tints are dark colours, so the light ink is pale and
 * the strong range starts later. A tile without a 7-day change is --fg at HEAT_NONE_MIX percent. */
export const HEAT_FAINT_MIN = 12;
export const HEAT_FAINT_MAX = 45;
export const HEAT_NONE_MIX = 10;

export interface HeatTokens {
  'heat-ink': string;
  'heat-strong-min': string;
}

export const HEAT: Record<ThemeName, HeatTokens> = {
  dark: { 'heat-ink': '#0e1320', 'heat-strong-min': '75%' },
  light: { 'heat-ink': '#ffffff', 'heat-strong-min': '95%' },
};

function declarations(t: ThemeTokens, h: HeatTokens): string {
  const colours = (Object.keys(t) as (keyof ThemeTokens)[]).map((k) => `--${k}: ${t[k]};`);
  const heat = (Object.keys(h) as (keyof HeatTokens)[]).map((k) => `--${k}: ${h[k]};`);
  return [...colours, ...heat].join(' ');
}

/** Each issuer's monogram in its own colours, the same in both themes (a brand colour does not
 * change with the page). Read 2026-11-18 from the issuer's own site or design system, never from
 * memory: Robinhood #CCFF00 with #110E08 (robinhood.com, the colours its page uses most); Coinbase
 * #0052FF, "Coinbase brand blue" (github.com/coinbase/cds); Ondo black and white (ondo.finance);
 * xStocks #005A50, the teal of its own mark (xstocks.fi/images/open-graph-image.jpg). bStocks has
 * no colour of its own to read, so it keeps the plain monogram. Colours only, no logo: a logo
 * needs the owner's permission (press.robinhood.com). */
export const ISSUER_MARKS: Readonly<Record<'robinhood' | 'coinbase' | 'ondo' | 'xstocks', { bg: string; ink: string }>> = {
  robinhood: { bg: '#ccff00', ink: '#110e08' },
  coinbase: { bg: '#0052ff', ink: '#ffffff' },
  ondo: { bg: '#000000', ink: '#ffffff' },
  xstocks: { bg: '#005a50', ink: '#ffffff' },
};

/** The monogram's class for an issuer id: its own colours where it has them. */
export function monoClass(id: string): string {
  return id in ISSUER_MARKS ? `mono-badge mono-${id}` : 'mono-badge';
}

/** Light unless the visitor chose dark: no rule follows the system's scheme. */
export function themeCss(): string {
  const marks = Object.entries(ISSUER_MARKS).map(([id, m]) => `--mono-${id}: ${m.bg}; --mono-${id}-ink: ${m.ink};`).join(' ');
  return [
    `:root { color-scheme: light; ${declarations(THEME.light, HEAT.light)} }`,
    `:root[data-theme="dark"] { color-scheme: dark; ${declarations(THEME.dark, HEAT.dark)} }`,
    `:root { ${marks} }`,
  ].join('\n');
}

export const THEME_STORAGE_KEY = 'pegproof-theme';

/** Runs in <head>, before the first paint, so a saved dark choice never flashes light. Any
 * storage failure (private window, blocked site data) means light. */
export const THEME_HEAD_SCRIPT = `(function () {
  try {
    if (localStorage.getItem('${THEME_STORAGE_KEY}') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  } catch (e) {}
})();`;

/** Shows the toggle (hidden without JavaScript, where it could do nothing) and flips light and
 * dark. The button's name stays "Dark theme"; aria-pressed says whether it is on. Saving is best
 * effort; the page changes either way. Each change is announced as a `pegproof-theme` event so the
 * charts can redraw in the new colours. */
export const THEME_TOGGLE_SCRIPT = `(function () {
  var btn = document.getElementById('theme-toggle');
  if (!btn) return;
  var root = document.documentElement;
  function dark() { return root.getAttribute('data-theme') === 'dark'; }
  btn.setAttribute('aria-pressed', dark() ? 'true' : 'false');
  btn.hidden = false;
  btn.addEventListener('click', function () {
    var next = dark() ? 'light' : 'dark';
    if (next === 'dark') root.setAttribute('data-theme', 'dark');
    else root.removeAttribute('data-theme');
    try { localStorage.setItem('${THEME_STORAGE_KEY}', next); } catch (e) {}
    btn.setAttribute('aria-pressed', next === 'dark' ? 'true' : 'false');
    document.dispatchEvent(new Event('pegproof-theme'));
  });
})();`;
