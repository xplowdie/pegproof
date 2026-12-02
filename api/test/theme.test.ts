import { describe, it, expect } from 'vitest';
import { BACKGROUND_TOKENS, ISSUER_MARKS, LEGACY, NON_TEXT_TOKENS, SPEC_TOKENS, TEXT_TOKENS, THEME, THEME_HEAD_SCRIPT, THEME_TOGGLE_SCRIPT, themeCss, type ThemeTokens } from '../src/render/theme.js';
import { PAGE_CSS, PAGE_CSS_HREF, PRELOAD_FONTS, SANS_STACK, SERIF_STACK } from '../src/render/styles.js';
import { renderLayout } from '../src/render/layout.js';

/** WCAG 2 relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Euclidean distance in OKLab (Ottosson 2020): about 0.02 is a just-noticeable difference. */
function oklabDistance(a: string, b: string): number {
  const lab = (hex: string) => {
    const [r, g, b] = [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const [l, m, s] = [
      0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b,
      0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b,
      0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b,
    ].map(Math.cbrt);
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
  };
  const [x, y] = [lab(a), lab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('colour tokens', () => {
  it('the contrast function reproduces known WCAG ratios', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });

  const pick = (t: Record<string, string>, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, t[k]]));

  it('carries the spec palette', () => {
    expect(pick(THEME.light, SPEC_TOKENS)).toEqual({
      bg: '#ffffff', surface: '#f7f8fa', sidebar: '#fafafb', ink: '#15171c', 'text-2': '#3b4048', muted: '#5b606b',
      line: '#e4e6ea', brand: '#8a3b12', proof: '#7a2a68', link: '#1f4fbf', match: '#1f7a4d', 'match-tint': '#e7f4ec', 'match-text': '#165c3a',
      differs: '#a4471c', 'differs-tint': '#fbefe8', open: '#5b4bc4', 'open-tint': '#f2f0fc', onekey: '#a6610c',
      notread: '#8a909c', rosette: '#dfe2e7',
    });
    expect(pick(THEME.dark, SPEC_TOKENS)).toEqual({
      bg: '#0e1320', surface: '#151c2b', sidebar: '#111827', ink: '#e6eaf2', 'text-2': '#c9cfdb', muted: '#9aa4b8',
      line: '#222a3c', brand: '#e0a96d', proof: '#e897bf', link: '#8fb4ff', match: '#4cc38a', 'match-tint': '#182f31', 'match-text': '#4cc38a',
      differs: '#f08a5d', 'differs-tint': '#32262a', open: '#a99cff', 'open-tint': '#272944', onekey: '#e8b04b',
      notread: '#5f6b86', rosette: '#3a4458',
    });
  });

  it('each legacy name carries its spec counterpart', () => {
    expect(LEGACY).toEqual({ fg: 'text-2', 'fg-strong': 'ink', border: 'line', accent: 'link', ok: 'match', warn: 'onekey', down: 'differs', 'open-bg': 'open-tint' });
    for (const t of ['light', 'dark'] as const) for (const [old, now] of Object.entries(LEGACY)) expect(THEME[t][old as keyof ThemeTokens], `${t} ${old}`).toBe(THEME[t][now as keyof ThemeTokens]);
  });

  it('names the text, non-text and background tokens', () => {
    expect([...TEXT_TOKENS]).toEqual(['ink', 'text-2', 'muted', 'proof', 'link', 'match', 'match-text', 'differs', 'open', 'onekey', 'fg', 'fg-strong', 'accent', 'ok', 'warn', 'down']);
    expect([...NON_TEXT_TOKENS]).toEqual(['brand', 'notread', 'match', 'differs', 'open', 'onekey']);
    expect([...BACKGROUND_TOKENS]).toEqual(['bg', 'surface', 'sidebar']);
  });

  for (const theme of ['dark', 'light'] as const) {
    for (const fg of TEXT_TOKENS) {
      for (const bg of BACKGROUND_TOKENS) {
        it(`${theme}: --${fg} on --${bg} reaches 4.5:1`, () => {
          expect(contrast(THEME[theme][fg], THEME[theme][bg])).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
    for (const mark of NON_TEXT_TOKENS) {
      for (const bg of ['bg', 'surface'] as const) {
        it(`${theme}: --${mark} as a mark on --${bg} reaches 3:1`, () => {
          expect(contrast(THEME[theme][mark], THEME[theme][bg])).toBeGreaterThanOrEqual(3);
        });
      }
    }
    it(`${theme}: the proof stamp's colour stays apart from every status colour, the link and the mark`, () => {
      const t = THEME[theme];
      for (const other of ['match', 'differs', 'open', 'onekey', 'link', 'brand'] as const)
        expect(oklabDistance(t.proof, t[other]), other).toBeGreaterThanOrEqual(0.11);
    });
    it(`${theme}: each state colour reads 4.5:1 on its tint`, () => {
      const t = THEME[theme];
      expect(contrast(t.match, t['match-tint'])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['match-text'], t['match-tint'])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t.differs, t['differs-tint'])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t.open, t['open-tint'])).toBeGreaterThanOrEqual(4.5);
      expect(t.open).not.toBe(t.link);
    });
  }
});

describe('issuer monograms', () => {
  it('carry each issuer\'s own colours, read from its site or design system; bStocks has none of its own', () => {
    expect(ISSUER_MARKS).toEqual({
      robinhood: { bg: '#ccff00', ink: '#110e08' },
      coinbase: { bg: '#0052ff', ink: '#ffffff' },
      ondo: { bg: '#000000', ink: '#ffffff' },
      xstocks: { bg: '#005a50', ink: '#ffffff' },
    });
  });

  it('the letter reads 4.5:1 on its colour, in both themes alike', () => {
    for (const [id, m] of Object.entries(ISSUER_MARKS)) expect(contrast(m.ink, m.bg), id).toBeGreaterThanOrEqual(4.5);
  });

  it('the colours are tokens, and each badge class uses its own', () => {
    for (const [id, m] of Object.entries(ISSUER_MARKS)) {
      expect(themeCss()).toContain(`--mono-${id}: ${m.bg}; --mono-${id}-ink: ${m.ink};`);
      expect(PAGE_CSS).toContain(`.mono-badge.mono-${id} { border-color: transparent; background: var(--mono-${id}); color: var(--mono-${id}-ink); }`);
    }
    // Ondo's black square keeps an edge on the dark page.
    expect(PAGE_CSS).toContain(':root[data-theme="dark"] .mono-badge.mono-ondo { border-color: var(--line); }');
  });
});

describe('theme CSS', () => {
  it('light by default, dark only when chosen, no system rule', () => {
    const css = themeCss();
    expect(css).toContain(':root { color-scheme: light; --bg: #ffffff;');
    expect(css).toContain(':root[data-theme="dark"] { color-scheme: dark; --bg: #0e1320;');
    expect(css).not.toContain('prefers-color-scheme');
    for (const theme of ['dark', 'light'] as const) {
      for (const [k, v] of Object.entries(THEME[theme])) expect(css).toContain(`--${k}: ${v};`);
    }
  });

  it('every colour a rosette slice uses stands out from the page by 3:1 in both themes', () => {
    for (const theme of ['light', 'dark'] as const)
      for (const t of ['ok', 'warn', 'down', 'open'] as const) expect(contrast(THEME[theme][t], THEME[theme].bg)).toBeGreaterThanOrEqual(3);
  });

  it('the rosette outline (--notread) stands out by 3:1 in both themes, so a mostly unread rosette keeps its shape', () => {
    for (const theme of ['light', 'dark'] as const) expect(contrast(THEME[theme].notread, THEME[theme].bg), theme).toBeGreaterThanOrEqual(3);
    expect(PAGE_CSS).toContain('stroke: var(--notread)');
  });

  it('the page links one style sheet, and no literal colour outside the token table', () => {
    const html = renderLayout('t', '<p>x</p>', {});
    expect(html).not.toContain('<style');
    expect(html.match(/<link rel="stylesheet"/g)!.length).toBe(1);
    expect(html).toContain(`<link rel="stylesheet" href="${PAGE_CSS_HREF}">`);
    expect(PAGE_CSS).toContain(themeCss());
    expect(PAGE_CSS.replace(themeCss(), '')).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});

describe('page head', () => {
  const html = renderLayout('t', '<p>x</p>', {});
  const head = html.slice(0, html.indexOf('</head>'));

  it('runs the saved-theme script before the style sheet, inside a try/catch', () => {
    const at = head.indexOf(`<script>${THEME_HEAD_SCRIPT}</script>`);
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(head.indexOf(`<link rel="stylesheet" href="${PAGE_CSS_HREF}">`));
    expect(THEME_HEAD_SCRIPT).toMatch(/try \{[\s\S]*localStorage\.getItem[\s\S]*\} catch \(e\) \{\}/);
  });

  it('loads the three self-hosted families, swapping in when ready', () => {
    const faces = PAGE_CSS.match(/@font-face \{[^}]*\}/g) ?? [];
    expect(faces).toHaveLength(5);
    for (const f of faces) expect(f).toContain('font-display: swap;');
    expect(faces.filter((f) => f.includes('unicode-range: U+2248, U+2260;'))).toHaveLength(2);
    expect(PAGE_CSS).toContain(`body { margin: 0; background: var(--bg); color: var(--text-2); font: 16px/1.55 ${SANS_STACK};`);
    expect(PAGE_CSS).toContain(`h1, h2 { font-family: ${SERIF_STACK};`);
    for (const f of PRELOAD_FONTS) expect(head).toContain(`<link rel="preload" href="${f}" as="font" type="font/woff2" crossorigin>`);
    expect(PRELOAD_FONTS).toEqual(['/fonts/ibm-plex-sans-v23-latin.woff2', '/fonts/source-serif-4-v15-latin.woff2']);
  });

  it('asks no third party for anything; on chart pages only uPlot comes from jsDelivr', () => {
    const refs = (h: string) => [...h.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    // Same-origin only: the two font preloads, the RSS feed's alternate link and the style sheet.
    expect(refs(head)).toEqual([...PRELOAD_FONTS, '/changes.xml', PAGE_CSS_HREF]);
    expect(PAGE_CSS).not.toMatch(/https?:|@import/);
    const charted = renderLayout('t', '<p>x</p>', { charts: true });
    for (const r of refs(charted.slice(0, charted.indexOf('</head>')))) {
      expect(r === '/changes.xml' || r === PAGE_CSS_HREF || PRELOAD_FONTS.includes(r) || r.startsWith('/vendor/uplot-1.6.32/')).toBe(true);
    }
  });

  it('the toggle is one button with a pressed state, hidden until its script runs', () => {
    expect(html).toContain('<button id="theme-toggle" class="theme-toggle" type="button" hidden aria-pressed="false">Dark theme</button>');
    expect(PAGE_CSS).toContain('.theme-toggle[hidden] { display: none; }');
    expect(THEME_TOGGLE_SCRIPT).toContain("'pegproof-theme'");
    expect(THEME_TOGGLE_SCRIPT).toContain('aria-pressed');
    expect(THEME_TOGGLE_SCRIPT).not.toContain('system');
  });
});
