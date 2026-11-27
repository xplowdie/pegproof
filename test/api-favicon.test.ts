import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Browsers and x402scan fetch /favicon.ico from the root without a <link>, so it must stay an ICO
// with the small sizes a tab and a listing draw.
describe('favicon', () => {
  it('api/public/favicon.ico is an ICO holding 16, 32 and 48 px images', () => {
    const ico = readFileSync(new URL('../api/public/favicon.ico', import.meta.url));
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2)]).toEqual([0, 1]);
    const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + 16 * i] || 256);
    expect(sizes).toEqual(expect.arrayContaining([16, 32, 48]));
  });

  it('api/public/icon-256.png, the image the ERC-8004 registration file names, is a 256 px PNG', () => {
    const png = readFileSync(new URL('../api/public/icon-256.png', import.meta.url));
    expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([256, 256]);
  });
});

describe('robots.txt', () => {
  it('points crawlers at the sitemap', () => {
    const robots = readFileSync(new URL('../api/public/robots.txt', import.meta.url), 'utf8');
    expect(robots).toContain('Sitemap: https://pegproof.com/sitemap.xml');
  });
});
