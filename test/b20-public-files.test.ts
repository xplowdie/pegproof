import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { B20_PUBLIC_FILES } from '../scripts/b20-public-files.js';

const B20 = new URL('../b20/', import.meta.url).pathname;
const listed = new Set<string>(B20_PUBLIC_FILES);

/** The relative imports of a TypeScript file, resolved to paths under b20/ (.js written for .ts). */
function localImports(file: string): string[] {
  const text = readFileSync(join(B20, file), 'utf8');
  return [...text.matchAll(/from '(\.{1,2}\/[^']+)'/g)].map((m) => {
    const target = normalize(join(dirname(file), m[1]!));
    return relative('.', target.replace(/\.js$/, '.ts'));
  });
}

describe('the public b20-verify file list', () => {
  it('names files that exist', () => {
    for (const f of B20_PUBLIC_FILES) expect(existsSync(join(B20, f)), f).toBe(true);
  });

  it('is closed under imports: everything a listed file loads is listed too', () => {
    for (const f of B20_PUBLIC_FILES.filter((x) => x.endsWith('.ts')))
      for (const imp of localImports(f)) expect(listed.has(imp), `${f} imports ${imp}`).toBe(true);
  });

  it('leaves the Worker out: no listed file loads Cloudflare APIs, the Worker env or the D1 store', () => {
    for (const f of B20_PUBLIC_FILES.filter((x) => x.endsWith('.ts'))) {
      const text = readFileSync(join(B20, f), 'utf8');
      expect(text, f).not.toMatch(/from 'cloudflare:|\/env\.js'|\/ingest\.js'|\/index\.js'|public-summary-store/);
    }
  });

  it('the public package names the same dependency versions as b20/package-lock.json', () => {
    const pub = JSON.parse(readFileSync(join(B20, 'publish/package.json'), 'utf8'));
    const lock = JSON.parse(readFileSync(join(B20, 'package-lock.json'), 'utf8')).packages;
    for (const [name, version] of Object.entries({ ...pub.dependencies, ...pub.devDependencies }))
      expect(lock[`node_modules/${name}`]?.version, name).toBe(version);
  });
});
