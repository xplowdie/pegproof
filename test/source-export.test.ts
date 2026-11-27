import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  configIdsFromWrangler,
  exportSource,
  isExcludedPath,
  neutralizePackageJson,
  redactWranglerIds,
  renderManifest,
  scanText,
  type ScanContext,
} from '../scripts/source-export.js';

// Fixtures that would trip the gate are assembled at runtime, so this file does not trip it itself.
const FAKE_CF_TOKEN = 'cf' + 'ut_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
const FAKE_PEM = '-----' + 'BEGIN EC PRIVATE KEY' + '-----';
const HEX64 = 'ab'.repeat(32);
const NEEDLE = 'zq' + 'needle' + 'xy';
const D1_ID = '00000000-1111-2222-3333-' + '444444444444';

const ctx: ScanContext = { identityNeedles: [NEEDLE], configIds: [{ kind: 'd1-database-id', value: D1_ID }] };

describe('isExcludedPath', () => {
  it.each([
    'docs/superpowers/plans/x.md',
    'docs/superpowers',
    'spike/notes.md',
    'spike/probes/a.ts',
    'CLAUDE-SECURITY-20261013-060859/report.md',
    'api/CLAUDE-SECURITY-x/y',
    '.hygiene-needles',
    'api/.hygiene-needles',
    '.dev.vars',
    'collector/.dev.vars',
    'collector/.dev.vars.production',
    '.superpowers/oss-prep-report.md',
    'api/.superpowers/x',
    'publish/README.md',
    'publish/package.json',
    'scripts/export-public.ts',
  ])('excludes %s', (p) => expect(isExcludedPath(p)).toBe(true));

  it.each(['README.md', 'docs/other.md', 'api/src/index.ts', 'test/spike-free.test.ts', 'registry/spike.json', 'superpowers.md', 'scripts/export-source.ts', 'docs/publish.md', 'api/src/publish/x.ts'])(
    'keeps %s',
    (p) => expect(isExcludedPath(p)).toBe(false)
  );
});

describe('scanText', () => {
  const kinds = (text: string, file = 'f.ts') => scanText(file, text, ctx).map((f) => f.kind);

  it('finds an identity needle in any case, by index, never echoing it', () => {
    const found = scanText('a.md', `hello ${NEEDLE.toUpperCase()} there`, ctx);
    expect(found).toEqual([{ kind: 'identity', file: 'a.md', line: 1, detail: 'needle #0' }]);
    expect(JSON.stringify(found)).not.toContain(NEEDLE);
  });

  it('finds an identity needle in the path', () => {
    expect(kinds('', `docs/${NEEDLE}.md`)).toEqual(['identity']);
  });

  it('finds a Cloudflare token shape and a PEM header', () => {
    expect(kinds(`TOKEN=${FAKE_CF_TOKEN}`)).toEqual(['cloudflare-token']);
    expect(kinds(FAKE_PEM)).toEqual(['private-key-block']);
  });

  it('a 64-hex string is informational, unless its line talks about a key or secret', () => {
    expect(kinds(`const TOPIC = '0x${HEX64}';`)).toEqual(['hex64']);
    expect(kinds(`const PRIV` + `ATE_KEY = '0x${HEX64}';`)).toEqual(['private-key-hex']);
    expect(kinds(`secret: ${HEX64}`)).toEqual(['private-key-hex']);
    expect(kinds('a'.repeat(65))).toEqual([]);
  });

  it('reports a configured id with its line', () => {
    expect(scanText('w.jsonc', `x\n"database_id": "${D1_ID}"`, ctx)).toEqual([{ kind: 'd1-database-id', file: 'w.jsonc', line: 2 }]);
  });

  it('clean text has no findings', () => {
    expect(kinds('export const x = 1;\n// nothing here\n')).toEqual([]);
  });
});

describe('configIdsFromWrangler', () => {
  it('reads database and account ids', () => {
    const text = `{ "account_id": "abc123", "d1_databases": [ { "binding": "DB", "database_id": "${D1_ID}" } ] }`;
    expect(configIdsFromWrangler(text)).toEqual([
      { kind: 'd1-database-id', value: D1_ID },
      { kind: 'cloudflare-account-id', value: 'abc123' },
    ]);
  });
});

describe('configIdsFromWrangler ignores placeholders', () => {
  it('a redacted file yields no ids', () => {
    expect(configIdsFromWrangler(redactWranglerIds(`{ "account_id": "abc123", "database_id": "${D1_ID}" }`))).toEqual([]);
  });
});

describe('redactWranglerIds', () => {
  it('replaces the account id and every database id, structurally, and nothing else', () => {
    const text = [
      '{',
      '  // a comment naming "database_id" stays as written',
      '  "account_id": "abc123",',
      '  "d1_databases": [',
      `    { "binding": "DB", "database_name": "x", "database_id": "${D1_ID}" },`,
      '    { "binding": "DB2", "database_id" :  "other-id" }',
      '  ],',
      '  "vars": { "NOTE": "abc123 elsewhere is not a key" }',
      '}',
    ].join('\n');
    const out = redactWranglerIds(text);
    expect(out).toContain('"account_id": "<your-cloudflare-account-id>"');
    expect(out).toContain('"database_id": "<your-d1-database-id>"');
    expect(out).toContain('"database_id" :  "<your-d1-database-id>"');
    expect(out).not.toContain(D1_ID);
    expect(out).not.toContain('other-id');
    expect(out).toContain('// a comment naming "database_id" stays as written');
    expect(out).toContain('"NOTE": "abc123 elsewhere is not a key"');
    expect(out.split('\n').length).toBe(text.split('\n').length);
  });
});

describe('neutralizePackageJson', () => {
  it('drops only the scripts that call the excluded export', () => {
    const pkg = {
      name: 'x',
      scripts: { test: 'vitest run', export: 'tsx scripts/export-public.ts', check: 'vitest run && tsx scripts/export-public.ts', copy: 'cp -r publish/ dist' },
      dependencies: { viem: '^2' },
    };
    const out = JSON.parse(neutralizePackageJson(JSON.stringify(pkg, null, 2) + '\n'));
    expect(out).toEqual({ name: 'x', scripts: { test: 'vitest run' }, dependencies: { viem: '^2' } });
  });

  it('returns a package.json with nothing to drop byte-for-byte unchanged', () => {
    const text = '{\n    "name": "x",\n    "scripts": { "test": "vitest run" }\n}\n';
    expect(neutralizePackageJson(text)).toBe(text);
  });
});

describe('renderManifest', () => {
  it('lists every file with its size and summarises counts only', () => {
    const text = renderManifest('deadbeef', [{ path: 'b.ts', size: 2 }, { path: 'a.ts', size: 5 }], [
      { kind: 'identity', file: 'a.ts', line: 1, detail: 'needle #0' },
      { kind: 'hex64', file: 'b.ts', line: 1 },
    ]);
    expect(text).toContain('files: 2');
    expect(text).toContain('total bytes: 7');
    expect(text).toContain('gate: FAIL (1 blocking finding(s))');
    expect(text).toContain('identity: 1 (blocking)');
    expect(text).toContain('hex64: 1 (informational)');
    expect(text.indexOf('5\ta.ts')).toBeLessThan(text.indexOf('2\tb.ts'));
    expect(text).not.toContain('needle #0');
  });
});

describe('exportSource (temporary git repository)', () => {
  function repo(files: Record<string, string>, untracked: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'source-export-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
    git('init', '-q');
    const write = (rel: string, body: string) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), body);
    };
    for (const [rel, body] of Object.entries(files)) write(rel, body);
    git('add', '-f', '-A');
    git('commit', '-q', '-m', 'fixture');
    for (const [rel, body] of Object.entries(untracked)) write(rel, body);
    return dir;
  }

  const run = (dir: string, needles: string[] = [NEEDLE]) =>
    exportSource({ repoRoot: dir, outDir: join(dir, 'out/src'), manifestPath: join(dir, 'out/MANIFEST.txt'), identityNeedles: needles });

  it('exports tracked files only, without the excluded paths, and passes a clean tree', () => {
    const dir = repo(
      {
        'README.md': 'hello\n',
        'api/src/a.ts': 'export const a = 1;\n',
        'api/wrangler.jsonc': `{ "account_id": "acc0123", "d1_databases": [{ "database_id": "${D1_ID}" }] }\n`,
        'docs/superpowers/plan.md': 'private plan\n',
        'docs/keep.md': 'kept\n',
        'spike/notes.md': 'probe\n',
        'CLAUDE-SECURITY-1/report.md': 'scan\n',
        '.dev.vars': 'X=1\n',
        'collector/.dev.vars': 'Y=2\n',
        '.hygiene-needles': 'whatever\n',
        '.superpowers/r.md': 'r\n',
      },
      { 'untracked.md': 'never exported\n' }
    );
    const result = run(dir);
    const out = join(dir, 'out/src');
    expect(result.files.map((f) => f.path).sort()).toEqual(['README.md', 'api/src/a.ts', 'api/wrangler.jsonc', 'docs/keep.md']);
    expect(existsSync(join(out, 'untracked.md'))).toBe(false);
    expect(existsSync(join(out, 'spike'))).toBe(false);
    expect(result.blocking).toBe(0);
    // The exported wrangler carries placeholders; the working tree keeps the real ids.
    const exported = readFileSync(join(out, 'api/wrangler.jsonc'), 'utf8');
    expect(exported).toContain('"account_id": "<your-cloudflare-account-id>"');
    expect(exported).toContain('"database_id": "<your-d1-database-id>"');
    expect(exported).not.toContain(D1_ID);
    expect(readFileSync(join(dir, 'api/wrangler.jsonc'), 'utf8')).toContain(D1_ID);
    expect(result.findings).toEqual([]);
    const manifest = readFileSync(join(dir, 'out/MANIFEST.txt'), 'utf8');
    expect(manifest).toContain('files: 4');
    expect(manifest).toContain('gate: PASS');
    expect(manifest).toMatch(/^6\tREADME\.md$/m);
  });

  it('blocks on an identity needle, a token shape or a key, and the manifest never names the needle', () => {
    const dir = repo({
      'a.md': `by ${NEEDLE}\n`,
      'b.env.example': `CF=${FAKE_CF_TOKEN}\n`,
      'c.pem.txt': `${FAKE_PEM}\n`,
    });
    const result = run(dir);
    expect(result.blocking).toBe(3);
    const manifest = readFileSync(join(dir, 'out/MANIFEST.txt'), 'utf8');
    expect(manifest).toContain('gate: FAIL (3 blocking finding(s))');
    expect(manifest).not.toContain(NEEDLE);
    expect(manifest).not.toContain(FAKE_CF_TOKEN);
  });

  it('blocks when a real wrangler id still appears anywhere else in the export', () => {
    const dir = repo({
      'collector/wrangler.jsonc': `{ "account_id": "acc0123", "d1_databases": [{ "database_id": "${D1_ID}" }] }\n`,
      'docs/ops.md': `the database is ${D1_ID}\n`,
      'scripts/x.ts': `const ACCOUNT = 'acc0123';\n`,
    });
    const result = run(dir);
    expect(result.blocking).toBe(2);
    expect(result.findings).toEqual([
      { kind: 'd1-database-id', file: 'docs/ops.md', line: 1 },
      { kind: 'cloudflare-account-id', file: 'scripts/x.ts', line: 1 },
    ]);
    expect(readFileSync(join(dir, 'out/MANIFEST.txt'), 'utf8')).not.toContain(D1_ID);
  });

  it('excludes publish/ and export-public.ts and drops the package.json scripts that call them', () => {
    const pkg = { name: 'p', scripts: { test: 'vitest run', export: 'tsx scripts/export-public.ts' } };
    const dir = repo({
      'package.json': JSON.stringify(pkg, null, 2) + '\n',
      'publish/README.md': 'separate export\n',
      'scripts/export-public.ts': 'export {};\n',
      'scripts/export-source.ts': 'export {};\n',
    });
    const result = run(dir);
    expect(result.files.map((f) => f.path).sort()).toEqual(['package.json', 'scripts/export-source.ts']);
    expect(JSON.parse(readFileSync(join(dir, 'out/src/package.json'), 'utf8')).scripts).toEqual({ test: 'vitest run' });
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts.export).toBe('tsx scripts/export-public.ts');
    expect(result.blocking).toBe(0);
  });

  it('re-running replaces the previous export', () => {
    const dir = repo({ 'a.md': 'a\n' });
    mkdirSync(join(dir, 'out/src'), { recursive: true });
    writeFileSync(join(dir, 'out/src/stale.md'), 'stale\n');
    const result = run(dir);
    expect(result.files.map((f) => f.path)).toEqual(['a.md']);
  });
});

// The source goes public (decided 2026-11-27): the committed tree itself must already be publishable,
// so the export is a copy, not a rewrite.
describe('the publishable tree as committed', () => {
  const ROOT = join(dirname(new URL(import.meta.url).pathname), '..');
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT }).toString().split('\0').filter((p) => p && !isExcludedPath(p));

  it("names no maintainer: the owner's first name appears in no publishable file", () => {
    const hits = tracked.filter((p) => {
      if (!existsSync(join(ROOT, p))) return false;
      const text = readFileSync(join(ROOT, p), 'utf8');
      return /\bIon\b/.test(text);
    });
    expect(hits).toEqual([]);
  });

  it('CLAUDE.md (internal working notes, it imports a private file) is not exported', () => {
    expect(isExcludedPath('CLAUDE.md')).toBe(true);
    expect(isExcludedPath('api/CLAUDE.md')).toBe(false);
  });

  it('README.md says every route is free: no payment wording', () => {
    const text = readFileSync(join(ROOT, 'README.md'), 'utf8');
    expect(text).not.toMatch(/USDC|paid through|paid `\/api|for the paid routes/);
    expect(text).toContain('## API');
    expect(text).toContain('Everything is free');
  });

  it('README.md links the two smaller public repositories', () => {
    const text = readFileSync(join(ROOT, 'README.md'), 'utf8');
    expect(text).toContain('## Related repositories');
    expect(text).toContain('https://github.com/xplowdie/rwa-registry');
    expect(text).toContain('https://github.com/xplowdie/b20-verify');
  });

  it('scripts/d1-read.ts holds no Cloudflare id: it reads them from api/wrangler.jsonc', () => {
    const text = readFileSync(join(ROOT, 'scripts/d1-read.ts'), 'utf8');
    expect(text).not.toMatch(/\b[0-9a-f]{32}\b/);
    expect(text).not.toMatch(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/);
    expect(text).toContain('api/wrangler.jsonc');
  });
});
