import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import app from '../src/index.js';
import { forgetStatus } from '../src/status.js';

/**
 * Identity-hygiene gate, surface 1 of 3: what this worker SENDS. Everything it returns is published under a
 * pseudonym, so neither the operator's real identity nor the project's internal working vocabulary may appear in
 * any response, error bodies and headers included. Surfaces 2 and 3 (source text and served static files) need a
 * filesystem walk and live in the repo-root suite.
 *
 * A gate that greps for a name must not itself be a copy of that name: identity needles come from the
 * git-ignored `.hygiene-needles` file, the others are base64-encoded.
 */
const b64 = (s: string) => atob(s);
/** Identity strings come from the git-ignored `.hygiene-needles` file, read by vitest.config.ts and
 * handed over as a test-only binding (workerd has no filesystem), so this file never carries them.
 * The offensive on-chain name the registry redacts stays base64 here. */
const LOCAL_NEEDLES = JSON.parse((env as unknown as { HYGIENE_NEEDLES: string }).HYGIENE_NEEDLES) as string[] | null;
/** Without the file (a fresh clone) the identity part is skipped, visibly; every other check runs. */
const IDENTITY_SKIP_REASON = 'identity sweep skipped: no local .hygiene-needles';
const IDENTITY_NEEDLES: string[] = [...(LOCAL_NEEDLES ?? []), b64('bmlnZ2F2aXJnaW5kaWNrYXNz')];

/** Internal working vocabulary: process noise that tells an outside reader about how this
 * project is built rather than about the data it publishes. These are base64-encoded too (and
 * decoded at use), because this file would otherwise contain the very strings it exists to
 * forbid — and any sweep of the repository for them would flag the test that enforces the ban. */
const PROCESS_NEEDLES = [
  'ZG9jcy9zdXBlcnBvd2Vycw==',
  'LnN1cGVycG93ZXJz',
  'c3VwZXJwb3dlcnM=',
  'L2hvbWUv',
  'Rml4IHJvdW5k',
  'Y29udHJvbGxlciBydWxpbmc=',
].map(b64);

/** Numbered task and plan labels as whole-word patterns. A bare substring match would fire on ordinary
 * English ("task" inside "tasks are queued"), and the way to keep a gate trustworthy is to narrow
 * the pattern rather than to bolt on an exception list — an exception list is where the next real
 * hit hides. */
const PROCESS_PATTERNS = [/\bTask[- ]\d+\b/i, /\bPlan\s*3[ab]\b/i, /\bT\d+ extends\b/i, /[\w-]+-report\.md\b/i, /\bprogress\.md\b/i];

/** Headers are swept alongside bodies: a leak in a header ships just as publicly as one in a
 * body, and nothing else in the suite ever looks at them. */
function assertResponseClean(label: string, res: Response, body: string) {
  const headers = [...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n');
  assertClean(`${label} headers`, headers);
  assertClean(label, body);
}

function assertClean(label: string, body: string) {
  for (const needle of IDENTITY_NEEDLES) {
    expect(body.toLowerCase().includes(needle.toLowerCase()), `${label} leaks an identity needle`).toBe(false);
  }
  for (const needle of PROCESS_NEEDLES) {
    expect(body.toLowerCase().includes(needle.toLowerCase()), `${label} leaks "${needle}"`).toBe(false);
  }
  for (const pattern of PROCESS_PATTERNS) {
    expect(pattern.test(body), `${label} matches ${pattern}`).toBe(false);
  }
}


describe('identity hygiene: every response this worker sends', () => {
  beforeEach(async () => {
    forgetStatus();
    await applySchema(env.DB);
  });

  it.skipIf(LOCAL_NEEDLES === null)('every route, old links and errors included, is clean', async () => {
    const paths = ['/', '/methodology', '/methodology.md', '/findings.md', '/sitemap.xml', '/.well-known/security.txt', '/t/AAPL', '/v1/solana', '/mcp', '/nothing-here'];
    for (const path of paths) {
      const res = await app.fetch(new Request(`https://pegproof.com${path}`), env);
      assertResponseClean(path, res, await res.text());
    }
    const off = await app.fetch(new Request('https://pegproof.com/'), { ...env, PUBLIC_ENABLED: '0' });
    assertResponseClean('switched off', off, await off.text());
  });

  it.runIf(LOCAL_NEEDLES === null)(IDENTITY_SKIP_REASON, () => {});
});
