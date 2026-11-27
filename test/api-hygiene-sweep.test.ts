import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { IDENTITY_SKIP_REASON, loadLocalIdentityNeedles } from '../scripts/hygiene-needles.js';

/**
 * Identity-hygiene gate, surfaces 2 and 3: the public worker's SOURCE TEXT and its SERVED FILES.
 *
 * Surface 1 (what the worker sends over HTTP) lives in `api/test/hygiene.test.ts`, which needs the
 * Workers runtime. These two need a real filesystem walk, which that runtime's `node:fs` shim
 * cannot do — so they live here, in the plain-Node suite, the same split every other disk-truth
 * test in this repo uses.
 *
 * Source comments are in scope too: identity and process strings must never appear in what the
 * worker serves or in its source.
 */
const b64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');
// Identity strings come from the git-ignored `.hygiene-needles` file (scripts/hygiene-needles.ts), so
// this file never carries them. The offensive on-chain name the registry redacts stays base64 here.
// Without the file (a fresh clone) the identity part is skipped, visibly; everything else still runs.
const LOCAL_NEEDLES = loadLocalIdentityNeedles(process.cwd());
const IDENTITY_NEEDLES = [...(LOCAL_NEEDLES ?? []), b64('bmlnZ2F2aXJnaW5kaWNrYXNz')];

// Base64-encoded for the same reason as IDENTITY_NEEDLES: this file would otherwise contain the very
// strings it exists to forbid. Decoded: the docs-tree path, its dot-directory variant, and two
// internal review-process phrases.
const PROCESS_NEEDLES = [
  'ZG9jcy9zdXBlcnBvd2Vycw==',
  'LnN1cGVycG93ZXJz',
  'Y29udHJvbGxlciBydWxpbmc=',
  'Rml4IHJvdW5k',
].map(b64);
const PROCESS_PATTERNS = [
  /\bTask[- ]\d+\b/i,
  /\bPlan\s*3[ab]\b/i,
  /[\w-]+-report\.md\b/i,
  /\bprogress\.md\b/i,
  /\/home\/[a-z_]+\//i, // an absolute developer path
];

const API = join(process.cwd(), 'api');
/** Everything under `api/`, not a list of subdirectories: the worker's root config files ship with
 * it and are just as readable, and a hand-written comment in `wrangler.jsonc` is precisely the kind
 * of thing an earlier, narrower sweep would never have seen. Generated and vendored trees are
 * skipped because they are not ours to write and would bury a real hit in noise. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.wrangler', 'dist']);

/** Exactly ONE file is skipped: the sibling gate, which has to name what it forbids and would
 * therefore always match itself. This file needs no exclusion — it lives in the repo-root `test/`,
 * which the walk never enters. Self-reference, not an exception list: an exception list is where
 * the next real hit hides, so this stays at one entry. */
const GATE_FILES = new Set([join(API, 'test', 'hygiene.test.ts')]);

function* walk(dir: string): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return; // a swept directory that doesn't exist yet is not a failure
  }
  for (const name of entries) {
    const p = join(dir, name);
    if (SKIP_DIRS.has(name)) continue;
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

function sweep(root: string): string[] {
  const hits: string[] = [];
  for (const file of walk(root)) {
    if (GATE_FILES.has(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue; // binary or unreadable: nothing textual to leak
    }
    const rel = file.slice(API.length + 1);
    for (const needle of IDENTITY_NEEDLES) {
      if (text.toLowerCase().includes(needle.toLowerCase())) hits.push(`${rel}: identity needle`);
    }
    for (const needle of PROCESS_NEEDLES) {
      if (text.toLowerCase().includes(needle.toLowerCase())) hits.push(`${rel}: "${needle}"`);
    }
    for (const pattern of PROCESS_PATTERNS) {
      const m = text.match(pattern);
      if (m) hits.push(`${rel}: ${pattern} -> "${m[0]}"`);
    }
  }
  return hits;
}

describe('identity hygiene — the public worker\'s source and served files', () => {
  it.skipIf(LOCAL_NEEDLES === null)(LOCAL_NEEDLES === null ? IDENTITY_SKIP_REASON : 'the sweep includes the local identity needles', () => {
    expect(LOCAL_NEEDLES!.length).toBeGreaterThan(0);
    expect(IDENTITY_NEEDLES.length).toBeGreaterThan(1);
  });

  it('every file under api/ carries nothing internal', () => {
    const hits = sweep(API);
    expect(hits, `hygiene hits:\n${hits.join('\n')}`).toEqual([]);
  });

  it('the sweep itself detects a planted hit — through the real walk-read-match pipeline', () => {
    // Asserting the regexes against a string would only prove the regexes. What has to hold is that
    // a file placed on disk under api/ actually reaches them, so this plants a real file and calls
    // the real sweep().
    const planted = join(API, 'src', '__hygiene_selftest_tmp.ts');
    try {
      writeFileSync(planted, '// see task-9-report.md for context\n');
      const hits = sweep(API);
      expect(hits.some((h) => h.includes('__hygiene_selftest_tmp'))).toBe(true);
    } finally {
      rmSync(planted, { force: true });
    }
    expect(sweep(API)).toEqual([]); // and the tree is clean again afterwards
  });
});
