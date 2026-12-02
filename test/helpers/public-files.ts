/**
 * The checks every standalone public repository's file list must pass (scripts/export-standalone.ts):
 * its files exist, the list is closed under imports, no listed file loads the Worker side, none carries
 * a provider key, and the public package pins the package's own lockfile versions.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { KEYED_RPC } from '../../scripts/export-standalone.js';

export function describePublicFiles(opts: { name: string; pkg: string; files: readonly string[]; workerSide: RegExp }): void {
  const dir = new URL(`../../${opts.pkg}/`, import.meta.url).pathname;
  const listed = new Set<string>(opts.files);
  const ts = opts.files.filter((x) => x.endsWith('.ts'));

  /** The relative imports of a TypeScript file (JSON fixtures included), as paths under the package. */
  const localImports = (file: string): string[] =>
    [...readFileSync(join(dir, file), 'utf8').matchAll(/from '(\.{1,2}\/[^']+)'/g)].map((m) => relative('.', normalize(join(dirname(file), m[1]!)).replace(/\.js$/, '.ts')));

  describe(`the public ${opts.name} file list`, () => {
    it('names files that exist', () => {
      for (const f of opts.files) expect(existsSync(join(dir, f)), f).toBe(true);
    });

    it('is closed under imports: everything a listed file loads is listed too', () => {
      for (const f of ts) for (const imp of localImports(f)) expect(listed.has(imp), `${f} imports ${imp}`).toBe(true);
    });

    it('leaves the Worker out: no listed file loads Cloudflare APIs, the Worker env or its store', () => {
      for (const f of ts) expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(opts.workerSide);
    });

    it('carries no provider key or keyed host', () => {
      for (const f of opts.files) expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(KEYED_RPC);
    });

    it(`the public package names the same dependency versions as ${opts.pkg}/package-lock.json`, () => {
      const pub = JSON.parse(readFileSync(join(dir, 'publish/package.json'), 'utf8'));
      const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')).packages;
      for (const [name, version] of Object.entries({ ...pub.dependencies, ...pub.devDependencies })) expect(lock[`node_modules/${name}`]?.version, name).toBe(version);
    });
  });
}
