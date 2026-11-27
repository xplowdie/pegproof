/**
 * `npm run export:source`: writes the publishable source tree to dist/pegproof-source/ and its
 * manifest to dist/pegproof-source.MANIFEST.txt (see source-export.ts). Local only: it pushes
 * nothing and creates nothing remote. Exits non-zero on any blocking hygiene finding.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { loadIdentityNeedles } from './hygiene-needles.js';
import { BLOCKING, countByKind, exportSource, prelaunchBlock, type FindingKind } from './source-export.js';

const ROOT = new URL('..', import.meta.url).pathname;
const blocked = prelaunchBlock(execFileSync('git', ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { cwd: ROOT }).toString().split('\0'));
if (blocked) {
  console.error(`NO EXPORT: ${blocked}`);
  process.exit(1);
}
const result = exportSource({
  repoRoot: ROOT,
  outDir: join(ROOT, 'dist/pegproof-source'),
  manifestPath: join(ROOT, 'dist/pegproof-source.MANIFEST.txt'),
  identityNeedles: loadIdentityNeedles(ROOT),
});

const total = result.files.reduce((s, f) => s + f.size, 0);
console.log(`exported commit ${result.commit}: ${result.files.length} files, ${total} bytes -> dist/pegproof-source/`);
const counts = countByKind(result.findings);
for (const k of Object.keys(counts) as FindingKind[]) {
  console.log(`  ${k}: ${counts[k]}${BLOCKING.has(k) ? ' (blocking)' : ''}`);
}
// Locations only, never the matched text.
for (const f of result.findings) {
  if (BLOCKING.has(f.kind)) {
    console.log(`  ${f.kind} at ${f.file}${f.line ? `:${f.line}` : ''}${f.detail ? ` (${f.detail})` : ''}`);
  }
}
if (result.blocking > 0) {
  console.error(`HYGIENE GATE FAILED: ${result.blocking} blocking finding(s); see above.`);
  process.exit(1);
}
console.log('gate: PASS (informational findings are for the owner to review)');
