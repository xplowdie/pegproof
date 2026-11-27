import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { reachesOutside } from '../scripts/registry-export.js';

// The public rwa-registry repo carries publish/ and registry/ only, so a registry file that refers
// to api/ or collector/ cannot run there. Such files are left out of the export.

describe('reachesOutside', () => {
  const file = 'registry/test/a.test.ts';

  it('a static import that climbs out of registry/', () => {
    expect(reachesOutside(file, `import { x } from '../../collector/scripts/gen-registry.js';`)).toBe(true);
  });

  it('a dynamic import that climbs out of registry/', () => {
    expect(reachesOutside(file, `const { fetchChunk } = await import('../../collector/scripts/ingest-relay.mjs');`)).toBe(true);
  });

  it('a URL built from import.meta.url that climbs out of registry/', () => {
    expect(reachesOutside(file, `readFileSync(new URL("../../api/src/registry.gen.json", import.meta.url))`)).toBe(true);
  });

  it('paths that stay inside registry/ are fine', () => {
    const text = [
      `import { buildRecords } from '../src/build.js';`,
      `readFileSync(new URL('../data/robinhood-chain.json', import.meta.url), 'utf8');`,
      `const f = './fixtures/a.json';`,
    ].join('\n');
    expect(reachesOutside(file, text)).toBe(false);
  });

  it('a file with no relative path at all is fine', () => {
    expect(reachesOutside(file, `import { describe } from 'vitest';\nconst u = 'https://pegproof.com/../x';`)).toBe(false);
  });

  // onboard-tokens.test.ts feeds '../../x' in as a hostile on-chain symbol: data, not a file it loads.
  it('a relative-looking string used as data is not a reference', () => {
    expect(reachesOutside(file, `['a symbol with path traversal', '../../x', 'X • Robinhood Token'],`)).toBe(false);
  });

  it('a sibling directory whose name starts with "registry" is still outside', () => {
    expect(reachesOutside(file, `import x from '../../registry-old/x.js';`)).toBe(true);
  });
});

describe('the real registry/ tree', () => {
  const root = new URL('..', import.meta.url).pathname;
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (e.name === 'node_modules' ? [] : files(join(dir, e.name))) : [join(dir, e.name)]
    );

  // Only tests may lean on the rest of the monorepo; the registry's own code must stand alone.
  it('nothing under registry/src or registry/scripts reaches outside registry/', () => {
    const offenders = ['registry/src', 'registry/scripts']
      .flatMap((d) => files(join(root, d)))
      .filter((f) => /\.(ts|mts|js|mjs)$/.test(f))
      .map((f) => relative(root, f))
      .filter((f) => reachesOutside(f, readFileSync(join(root, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
