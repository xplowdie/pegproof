/**
 * Builds a source tree for publishing from `git archive HEAD` and runs the hygiene gates over it.
 * Pure parts (path exclusion, text scanning, the manifest) are exported for test/source-export.test.ts;
 * scripts/export-source.ts is the command. Nothing here pushes, uploads or creates anything remote.
 *
 * Findings never carry the matched text: an identity needle is named by its index, a key-shaped
 * string by its file and line.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';

/** The marker committed while curated/ holds pre-launch data. */
export const PRELAUNCH_MARKER = 'curated/.prelaunch';

/** Why the source cannot be exported yet, or null. The api imports the module generated from
 * curated/, so the tree cannot be published without it, and curated/ is internal until launch. */
export function prelaunchBlock(tracked: readonly string[]): string | null {
  return tracked.includes(PRELAUNCH_MARKER)
    ? `${PRELAUNCH_MARKER} is committed: curated/ holds pre-launch data, so there is no source export before launch (delete the marker at launch).`
    : null;
}

/** Tracked paths that never leave the repository. */
export function isExcludedPath(path: string): boolean {
  const segments = path.split('/');
  const base = segments[segments.length - 1];
  if (path === 'docs/superpowers' || path.startsWith('docs/superpowers/')) return true;
  if (segments[0] === 'spike') return true;
  // Internal working notes for the coding agent; it imports a file under .superpowers/.
  if (path === 'CLAUDE.md') return true;
  if (segments.some((s) => s.startsWith('CLAUDE-SECURITY-'))) return true;
  if (segments.some((s) => s === '.superpowers')) return true;
  if (base === '.hygiene-needles') return true;
  if (base.startsWith('.dev.vars')) return true;
  // The separate registry export (scripts/export-public.ts and its publish/ template) is not part of
  // this source release.
  if (segments[0] === 'publish') return true;
  if (path === 'scripts/export-public.ts') return true;
  return false;
}

export type FindingKind =
  | 'identity' // an identity needle (blocking)
  | 'cloudflare-token' // a Cloudflare user API token shape (blocking)
  | 'private-key-block' // a PEM block header (blocking)
  | 'private-key-hex' // a 64-hex string on a line that talks about a key or secret (blocking)
  | 'forbidden-path' // a path the exclusion rules should have removed (blocking)
  | 'hex64' // any other 64-hex string: tx hashes, topics, fixtures (informational)
  | 'd1-database-id' // a real D1 database id left anywhere after the wrangler files are redacted (blocking)
  | 'cloudflare-account-id'; // a real account id left anywhere after the wrangler files are redacted (blocking)

export const BLOCKING: ReadonlySet<FindingKind> = new Set([
  'identity',
  'cloudflare-token',
  'private-key-block',
  'private-key-hex',
  'forbidden-path',
  'd1-database-id',
  'cloudflare-account-id',
]);

export interface Finding {
  kind: FindingKind;
  file: string;
  line: number;
  /** For identity: the needle's index in the list. Never the matched text. */
  detail?: string;
}

export interface ScanContext {
  identityNeedles: readonly string[];
  /** Literal ids reported wherever they appear (D1 database ids, account ids). */
  configIds: ReadonlyArray<{ kind: 'd1-database-id' | 'cloudflare-account-id'; value: string }>;
}

// Built so this file does not match its own patterns.
const CF_TOKEN_RE = new RegExp('cf' + 'ut_[A-Za-z0-9_-]{20,}');
const PEM_RE = new RegExp('-{5}' + 'BEGIN [A-Z0-9 ]+-{5}');
const HEX64_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
const KEY_CONTEXT_RE = /priv(?:ate)?[\s_-]*key|secret|mnemonic|seed[\s_-]*phrase|signer/i;

/** Every finding in one file's text, line by line. */
export function scanText(file: string, text: string, ctx: ScanContext): Finding[] {
  const out: Finding[] = [];
  const lowerNeedles = ctx.identityNeedles.map((n) => n.toLowerCase());
  lowerNeedles.forEach((n, i) => {
    if (file.toLowerCase().includes(n)) out.push({ kind: 'identity', file, line: 0, detail: `needle #${i} in path` });
  });
  const lines = text.split('\n');
  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln];
    const lower = line.toLowerCase();
    const at = ln + 1;
    lowerNeedles.forEach((n, i) => {
      if (lower.includes(n)) out.push({ kind: 'identity', file, line: at, detail: `needle #${i}` });
    });
    if (CF_TOKEN_RE.test(line)) out.push({ kind: 'cloudflare-token', file, line: at });
    if (PEM_RE.test(line)) out.push({ kind: 'private-key-block', file, line: at });
    const hexes = line.match(HEX64_RE) ?? [];
    for (let h = 0; h < hexes.length; h++) {
      out.push({ kind: KEY_CONTEXT_RE.test(line) ? 'private-key-hex' : 'hex64', file, line: at });
    }
    for (const id of ctx.configIds) {
      if (lower.includes(id.value.toLowerCase())) out.push({ kind: id.kind, file, line: at });
    }
  }
  return out;
}

/** Findings for the path itself (the exclusion rules are applied again, as a gate). */
export function scanPath(file: string): Finding[] {
  return isExcludedPath(file) ? [{ kind: 'forbidden-path', file, line: 0 }] : [];
}

export const ACCOUNT_ID_PLACEHOLDER = '<your-cloudflare-account-id>';
export const D1_DATABASE_ID_PLACEHOLDER = '<your-d1-database-id>';

const DATABASE_ID_RE = /("database_id"\s*:\s*")([^"]*)(")/g;
const ACCOUNT_ID_RE = /("account_id"\s*:\s*")([^"]*)(")/g;
const isPlaceholder = (v: string) => v === '' || v.startsWith('<');

/** Real `database_id` and `account_id` values in a wrangler.jsonc text (placeholders are not ids). */
export function configIdsFromWrangler(text: string): ScanContext['configIds'] {
  const out: Array<{ kind: 'd1-database-id' | 'cloudflare-account-id'; value: string }> = [];
  for (const m of text.matchAll(DATABASE_ID_RE)) if (!isPlaceholder(m[2])) out.push({ kind: 'd1-database-id', value: m[2] });
  for (const m of text.matchAll(ACCOUNT_ID_RE)) if (!isPlaceholder(m[2])) out.push({ kind: 'cloudflare-account-id', value: m[2] });
  return out;
}

/** The same wrangler.jsonc text with every `account_id` and `database_id` value replaced by a
 * placeholder. Only the key/value pairs change: comments, layout and other values stay as written. */
export function redactWranglerIds(text: string): string {
  return text
    .replace(ACCOUNT_ID_RE, (_m, a: string, _v: string, b: string) => `${a}${ACCOUNT_ID_PLACEHOLDER}${b}`)
    .replace(DATABASE_ID_RE, (_m, a: string, _v: string, b: string) => `${a}${D1_DATABASE_ID_PLACEHOLDER}${b}`);
}

/** A script command that needs a path this export leaves out. */
const EXCLUDED_REFERENCE_RE = /export-public|(?:^|[\s'"=(./])publish\//;

/** The same package.json text without the `scripts` entries that call the excluded registry export.
 * A package.json with nothing to drop comes back unchanged, byte for byte. */
export function neutralizePackageJson(text: string): string {
  const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
  if (!pkg.scripts) return text;
  const kept = Object.entries(pkg.scripts).filter(([, cmd]) => !EXCLUDED_REFERENCE_RE.test(cmd));
  if (kept.length === Object.keys(pkg.scripts).length) return text;
  pkg.scripts = Object.fromEntries(kept);
  return JSON.stringify(pkg, null, 2) + '\n';
}

export function countByKind(findings: readonly Finding[]): Record<FindingKind, number> {
  const counts = {
    identity: 0,
    'cloudflare-token': 0,
    'private-key-block': 0,
    'private-key-hex': 0,
    'forbidden-path': 0,
    hex64: 0,
    'd1-database-id': 0,
    'cloudflare-account-id': 0,
  } as Record<FindingKind, number>;
  for (const f of findings) counts[f.kind]++;
  return counts;
}

export interface ExportedFile {
  path: string;
  size: number;
}

/** The manifest: summary (counts only), then every file with its size. */
export function renderManifest(commit: string, files: readonly ExportedFile[], findings: readonly Finding[]): string {
  const counts = countByKind(findings);
  const total = files.reduce((s, f) => s + f.size, 0);
  const blocking = findings.filter((f) => BLOCKING.has(f.kind)).length;
  const lines = [
    `pegproof source export of commit ${commit}`,
    `files: ${files.length}`,
    `total bytes: ${total}`,
    `gate: ${blocking === 0 ? 'PASS' : 'FAIL'} (${blocking} blocking finding(s))`,
    ...(Object.keys(counts) as FindingKind[]).map((k) => `  ${k}: ${counts[k]}${BLOCKING.has(k) ? ' (blocking)' : ' (informational)'}`),
    '',
    'size\tpath',
    ...[...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => `${f.size}\t${f.path}`),
    '',
  ];
  return lines.join('\n');
}

function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? posix.join(rel, e.name) : e.name;
    if (e.isDirectory()) out.push(...walk(dir, r));
    else out.push(r);
  }
  return out;
}

export interface ExportOptions {
  repoRoot: string;
  outDir: string;
  manifestPath: string;
  identityNeedles: readonly string[];
}

export interface ExportResult {
  commit: string;
  files: ExportedFile[];
  findings: Finding[];
  blocking: number;
}

/** Exports HEAD's tracked files minus the exclusions into `outDir`, scans the result, writes the manifest. */
export function exportSource(opts: ExportOptions): ExportResult {
  const git = (args: string[], input?: Buffer) =>
    execFileSync('git', args, { cwd: opts.repoRoot, env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' }, input, maxBuffer: 1 << 30 });
  const commit = git(['rev-parse', 'HEAD']).toString().trim();
  const tracked = git(['ls-tree', '-r', '-z', '--name-only', 'HEAD']).toString().split('\0').filter((p) => p !== '');
  const blocked = prelaunchBlock(tracked);
  if (blocked) throw new Error(blocked);
  const keep = tracked.filter((p) => !isExcludedPath(p));

  rmSync(opts.outDir, { recursive: true, force: true });
  mkdirSync(opts.outDir, { recursive: true });
  if (keep.length > 0) {
    const tar = git(['archive', '--format=tar', 'HEAD', '--', ...keep]);
    execFileSync('tar', ['-x', '-f', '-', '-C', opts.outDir], { input: tar, maxBuffer: 1 << 30 });
  }

  const paths = walk(opts.outDir).sort();
  // The real ids come from the committed wrangler files and their working-tree copies; the exported
  // copies get placeholders, and any real id left anywhere in the export then blocks the gate.
  const configIds: ScanContext['configIds'][number][] = [];
  for (const p of paths.filter((p) => p === 'wrangler.jsonc' || p.endsWith('/wrangler.jsonc'))) {
    const exported = join(opts.outDir, p);
    const text = readFileSync(exported, 'utf8');
    configIds.push(...configIdsFromWrangler(text));
    if (existsSync(join(opts.repoRoot, p))) configIds.push(...configIdsFromWrangler(readFileSync(join(opts.repoRoot, p), 'utf8')));
    writeFileSync(exported, redactWranglerIds(text));
  }
  for (const p of paths.filter((p) => p === 'package.json' || p.endsWith('/package.json'))) {
    const exported = join(opts.outDir, p);
    const text = readFileSync(exported, 'utf8');
    const neutral = neutralizePackageJson(text);
    if (neutral !== text) writeFileSync(exported, neutral);
  }
  const uniqueIds = [...new Map(configIds.map((c) => [`${c.kind}:${c.value}`, c])).values()];
  const ctx: ScanContext = { identityNeedles: opts.identityNeedles, configIds: uniqueIds };

  const files: ExportedFile[] = [];
  const findings: Finding[] = [];
  for (const p of paths) {
    const full = join(opts.outDir, p);
    files.push({ path: p, size: statSync(full).size });
    findings.push(...scanPath(p), ...scanText(p, readFileSync(full, 'utf8'), ctx));
  }
  writeFileSync(opts.manifestPath, renderManifest(commit, files, findings));
  return { commit, files, findings, blocking: findings.filter((f) => BLOCKING.has(f.kind)).length };
}
