/// <reference path="../api/worker-configuration.d.ts" />
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PAGE_CSS } from '../api/src/page.js';

// The pages load their two typefaces from pegproof.com itself; these are the files they name.
const pub = (p: string) => new URL(`../api/public${p}`, import.meta.url);
const named = [...PAGE_CSS.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]!.replace(/['"]/g, '')).sort();

describe('self-hosted fonts', () => {
  it('ships exactly the two files the page names, under 120,000 bytes together', () => {
    const onDisk = readdirSync(pub('/fonts')).filter((f) => f.endsWith('.woff2')).map((f) => `/fonts/${f}`).sort();
    expect(named).toEqual(onDisk);
    expect(onDisk).toHaveLength(2);
    expect(onDisk.reduce((s, f) => s + statSync(pub(f)).size, 0)).toBeLessThan(120_000);
  });

  it('serves them as immutable', () => {
    expect(readFileSync(pub('/_headers'), 'utf8')).toMatch(/\/fonts\/\*\n\s+Cache-Control: public, max-age=31536000, immutable/);
  });

  it('carries the OFL notices and the sources', () => {
    for (const f of ['OFL-source-serif-4.txt', 'OFL-ibm-plex.txt']) expect(readFileSync(pub(`/licenses/${f}`), 'utf8')).toContain('SIL OPEN FONT LICENSE');
    const sources = readFileSync(pub('/licenses/fonts.txt'), 'utf8');
    for (const f of named) expect(sources).toContain(f.replace('/fonts/', ''));
  });
});
