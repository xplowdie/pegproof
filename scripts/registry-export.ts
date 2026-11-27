import { posix } from 'node:path';

// A relative path used to load something: a static import or re-export (`from '…'`, `import '…'`),
// a dynamic import(), a require() or a new URL(…, import.meta.url). A quoted '../x' anywhere else is
// data (onboard-tokens.test.ts feeds one in as a hostile token symbol).
const RELATIVE_PATH = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bnew\s+URL\s*\(\s*)(['"`])(\.{1,2}\/[^'"`\s]*)\1/g;

/**
 * True when `file` (repo-relative, under `root`) names a relative path that resolves outside
 * `root`. The public rwa-registry repo holds publish/ and registry/ only, so such a file cannot
 * run there and is left out of the export.
 */
export function reachesOutside(file: string, text: string, root = 'registry'): boolean {
  const dir = posix.dirname(file);
  for (const m of text.matchAll(RELATIVE_PATH)) {
    const target = posix.normalize(posix.join(dir, m[2]));
    if (target !== root && !target.startsWith(`${root}/`)) return true;
  }
  return false;
}
