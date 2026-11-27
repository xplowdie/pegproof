import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { UPLOT_BASE, UPLOT_CSS_SRI, UPLOT_JS_SRI } from '../api/src/render/chart-assets.js';

// The browser refuses a script or stylesheet whose bytes do not match its integrity attribute, so a
// vendored file swapped without its hash (or the reverse) would silently drop the charts back to SVG.
const sri = (path: string) => `sha384-${createHash('sha384').update(readFileSync(new URL(`../api/public${path}`, import.meta.url))).digest('base64')}`;

describe('vendored uPlot', () => {
  it('the served files match the integrity hashes the pages declare', () => {
    expect(sri(`${UPLOT_BASE}/uPlot.iife.min.js`)).toBe(UPLOT_JS_SRI);
    expect(sri(`${UPLOT_BASE}/uPlot.min.css`)).toBe(UPLOT_CSS_SRI);
  });
});
