import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exportSource } from '../scripts/source-export.js';

// Curated data (corporate actions, open questions, the Minters history) holds internal findings until
// launch. The api imports its generated module, so excluding curated/ alone would publish an api that
// does not compile: the source export refuses outright while curated/.prelaunch is committed.

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'curated-export-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
  git('init', '-q');
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  git('add', '-f', '-A');
  git('commit', '-q', '-m', 'fixture');
  return dir;
}
const run = (dir: string) => exportSource({ repoRoot: dir, outDir: join(dir, 'out/src'), manifestPath: join(dir, 'out/MANIFEST.txt'), identityNeedles: [] });

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe('curated data before launch', () => {
  it('the source export refuses while curated/.prelaunch is committed', () => {
    const dir = repo({ 'README.md': 'hi\n', 'curated/.prelaunch': '', 'curated/open-questions.json': '[]\n' });
    expect(() => run(dir)).toThrow(/curated\/\.prelaunch/);
  });

  it('the source export runs once the marker is gone', () => {
    const dir = repo({ 'README.md': 'hi\n', 'curated/open-questions.json': '[]\n' });
    expect(run(dir).files.map((f) => f.path)).toContain('curated/open-questions.json');
  });

  it('no curated file lives under registry/, which is exported whole', () => {
    const root = new URL('../registry', import.meta.url).pathname;
    const names = walk(root).map((p) => p.split('/').pop());
    for (const name of ['corporate-actions.json', 'open-questions.json', 'minters-history.json']) expect(names).not.toContain(name);
  });
});
