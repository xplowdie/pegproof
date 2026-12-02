/**
 * Assembles a standalone public repository from one package of the monorepo: its publish/ folder plus
 * a closed list of files (the command, the modules it loads, their pure tests and fixtures), into
 * dist/<name>. The Worker, its D1 store and its deploy files stay private. Local only: it pushes
 * nothing. The maintainer reviews, then commits as xplowdie, runs the mirror gates and pushes.
 * Shared by export:b20 (b20-verify) and export:solana (token2022-powers), so one hygiene gate serves both.
 */
import { cp, mkdir, rm, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { loadIdentityNeedles } from './hygiene-needles.js';

const ROOT = new URL('..', import.meta.url).pathname;

/** A provider's key or keyed host; the public tests use example.com URLs and fake keys. */
export const KEYED_RPC = /helius-rpc\.com|chainstack\.com|api-key=[0-9a-f]{8}-|alchemy\.com\/v2\/[A-Za-z0-9_-]{8,}/i;

export async function exportStandalone(opts: { pkg: string; name: string; files: readonly string[] }): Promise<void> {
  const PKG = join(ROOT, opts.pkg);
  const DIST = join(ROOT, 'dist', opts.name);
  const STAGE = join(ROOT, 'dist', `${opts.name}-stage`);

  // 1. Assemble.
  await rm(STAGE, { recursive: true, force: true });
  await mkdir(STAGE, { recursive: true });
  await cp(join(PKG, 'publish'), STAGE, { recursive: true });
  for (const f of opts.files) {
    await mkdir(dirname(join(STAGE, f)), { recursive: true });
    await cp(join(PKG, f), join(STAGE, f));
  }

  // 2. Hygiene gate, the same needles as the registry export: identity from the git-ignored
  // .hygiene-needles file, the rest base64-encoded so this script never carries them.
  const b64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');
  const NEEDLES = [...loadIdentityNeedles(ROOT), ...['bmlnZ2F2aXJnaW5kaWNrYXNz', 'c3Bpa2UvUkVTVUxUUw=='].map(b64)];
  async function* walk(dir: string): AsyncGenerator<string> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') yield* walk(p); }
      else yield p;
    }
  }
  const hits: string[] = [];
  for await (const f of walk(STAGE)) {
    const text = (await readFile(f, 'utf8').catch(() => '')).toLowerCase();
    for (const [i, n] of NEEDLES.entries()) if (text.includes(n.toLowerCase())) hits.push(`${f}: needle#${i}`);
    if (/\.superpowers|docs\/superpowers|database_id|account_id/.test(text)) hits.push(`${f}: private path or Cloudflare id`);
    if (KEYED_RPC.test(text)) hits.push(`${f}: RPC key or keyed host`);
  }
  if (hits.length) { console.error('HYGIENE GATE FAILED:\n' + hits.join('\n')); process.exit(1); }

  // 3. The assembled tree stands alone: its own install, tests and typecheck.
  execSync('npm install --no-audit --no-fund', { cwd: STAGE, stdio: 'inherit' });
  execSync('npx vitest run && npx tsc --noEmit', { cwd: STAGE, stdio: 'inherit' });

  // 4. Into the clone: an existing clone gets the stage synced over (.git and node_modules kept) and
  // is left for review; a first export starts the history as xplowdie.
  const cloned = await stat(join(DIST, '.git')).then(() => true, () => false);
  if (cloned) {
    execSync(`rsync -a --delete --exclude=.git --exclude=.gitignore --exclude=node_modules ${STAGE}/ ${DIST}/`);
    await rm(STAGE, { recursive: true, force: true });
    console.log(`synced into ${DIST}; review, commit as xplowdie, run the mirror gates, then push:`);
    console.log(execSync('git status --short', { cwd: DIST }).toString() || '  (no changes)');
  } else {
    await rm(DIST, { recursive: true, force: true });
    await rename(STAGE, DIST);
    execSync('git init -q -b main', { cwd: DIST });
    execSync('git config user.name "xplowdie"', { cwd: DIST });
    execSync('git config user.email "xplowdie@users.noreply.github.com"', { cwd: DIST });
    await writeFile(join(DIST, '.gitignore'), 'node_modules/\n');
    execSync('git add -A', { cwd: DIST });
    execSync(`git commit -q -m "${opts.name}: initial export"`, { cwd: DIST });
    console.log('export OK →', DIST);
  }
}
