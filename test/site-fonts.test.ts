import { readFileSync, readdirSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FONT_FILES, PAGE_CSS } from '../api/src/render/styles.js';

// The pages load their three typefaces from pegproof.com itself; these are the files they name.
const pub = (p: string) => new URL(`../api/public${p}`, import.meta.url);

describe('self-hosted fonts', () => {
  it('ships the five files the stylesheet names, under 120,000 bytes together', () => {
    const onDisk = readdirSync(pub('/fonts')).filter((f) => f.endsWith('.woff2')).map((f) => `/fonts/${f}`).sort();
    expect([...FONT_FILES].sort()).toEqual(onDisk);
    expect(onDisk).toHaveLength(5);
    const total = onDisk.reduce((s, f) => s + statSync(pub(f)).size, 0);
    expect(total).toBeLessThan(120_000);
  });

  it('every url() in the stylesheet is one of those files, each named once', () => {
    const urls = [...PAGE_CSS.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]!.replace(/['"]/g, ''));
    expect(urls.sort()).toEqual([...FONT_FILES].sort());
  });

  it('serves them as immutable', () => {
    expect(readFileSync(pub('/_headers'), 'utf8')).toMatch(/\/fonts\/\*\n\s+Cache-Control: public, max-age=31536000, immutable/);
  });

  it('carries the OFL notices and the sources', () => {
    for (const f of ['OFL-source-serif-4.txt', 'OFL-ibm-plex.txt']) expect(readFileSync(pub(`/licenses/${f}`), 'utf8')).toContain('SIL OPEN FONT LICENSE');
    const sources = readFileSync(pub('/licenses/fonts.txt'), 'utf8');
    for (const f of FONT_FILES) expect(sources).toContain(f.replace('/fonts/', ''));
    expect(sources).toContain('SIL Open Font License 1.1');
  });
});
