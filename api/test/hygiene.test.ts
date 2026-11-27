import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applySchema } from './helpers/d1-budget.js';
import app from '../src/index.js';
import { paidRoutesApp } from '../src/paid-routes.js';
import { __resetX402ForTest } from '../src/x402-gate.js';

// The paid-route requests below build this isolate's payment gate.
afterEach(() => __resetX402ForTest());

/**
 * Identity-hygiene gate, surface 1 of 3: what this worker actually SENDS.
 *
 * Everything this worker returns is published under a pseudonym. The operator's real identity and
 * the project's internal working vocabulary must not be legible in any response — including error
 * bodies, which is where internal detail leaks in most systems and which no page-rendering test
 * ever looks at.
 *
 * Surfaces 2 and 3 (source text and served static files) need a real filesystem walk, which this
 * runtime's `node:fs` shim cannot do — they live in the repo-root suite instead.
 *
 * What this surface deliberately does NOT reach, so nobody mistakes it for exhaustive:
 *   - `/registry.json` and the other files under `public/` are served by the platform, not by this
 *     app, so no request here can fetch them — their CONTENT is swept from disk by surface 3.
 *   - Render branches no fixture drives (ambiguous ticker, not-yet-materialized rows) never appear
 *     in a response here; surface 2 covers any fixed string they would emit, whatever the branch.
 *
 * `ledger` is deliberately NOT a needle: `ledger_as_of_block` and `ledger_coverage` are published
 * API field names — this product's subject IS an issuance ledger. A gate that fires on its own
 * domain vocabulary gets muted, and a muted gate catches nothing. The internal artifact that word
 * could have pointed at is matched precisely instead (a `progress` notes file).
 *
 * A gate that greps for a name must not itself be a copy of that name sitting in the repository: identity
 * needles come from the git-ignored `.hygiene-needles` file, the others are base64-encoded.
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

/** The gate quotes this address in every 402 and refuses to (503) without a valid one, so a paid
 * route cannot answer 402 at all without it. Production supplies the real value as a secret; the
 * gate only needs a syntactically valid one. */
const PAY_TO_ADDRESS_FIXTURE = '0x000000000000000000000000000000000000dead';

const REAL_TICKER = 'ADBE';
const REAL_IMPOSTOR_ADDRESS = '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3';

describe('identity hygiene — every response this worker sends', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
    const asOfTime = new Date(Date.now() - 5 * 60_000).toISOString();
    const json = JSON.stringify({
      as_of_time: asOfTime,
      as_of_block: 64_000_000,
      last_event_block: 64_000_000,
      tokens: [
        {
          token_id: 1,
          ticker: REAL_TICKER,
          address: '0x232b8ed6377be97813853b0ac104c4cda8378d1b',
          state_as_of_block: 64_000_000,
          state_as_of_time: asOfTime,
          total_supply: '1000000000000000000000',
          treasury_balance: '500000000000000000000',
          ui_multiplier: '1000000000000000000',
          ledger_as_of_block: 64_000_000,
          ledger_coverage_24h: 'complete',
          ledger_coverage_7d: 'complete',
          events_24h: 3,
          events_7d: 20,
          flags: [],
        },
      ],
    });
    await env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)')
      .bind(json, asOfTime, 64_000_000)
      .run();
    const adbeAddress = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
    await env.DB.prepare(
      "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, ?, 18, 'treasury', '[]')"
    ).bind(adbeAddress, REAL_TICKER).run();
    await env.DB.prepare(
      `INSERT INTO public_token_summary (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, treasury_balance,
         ui_multiplier, ledger_as_of_block, ledger_coverage_24h, ledger_coverage_7d, events_24h, events_7d, flags, updated_at)
       VALUES (1, ?, ?, 64000000, ?, '1000000000000000000000', '500000000000000000000', '1000000000000000000', 64000000,
         'complete', 'complete', 3, 20, '[]', ?)`
    ).bind(REAL_TICKER, adbeAddress, asOfTime, asOfTime).run();
    await env.DB.prepare(
      "INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES (1, 64000000, '1000000000000000000000', '1000000000000000000000', '0', 'match', ?)"
    ).bind(asOfTime).run();
    await env.DB.prepare("INSERT INTO public_token_series (token_id, json, built_day) VALUES (1, ?, '2026-10-06')")
      .bind(JSON.stringify({
        token_id: 1, built_day: '2026-10-06', multiplier_from: '2026-10-05', gaps: [],
        points: [['2026-10-05', 63_936_000 - 1, '1000000000000000000000', 1000, null], ['2026-10-06', 63_972_000 - 1, '1000000000000000000000', 1000, null]],
      }))
      .run();
    await env.DB.prepare(
      "INSERT INTO public_weekly_reports (week, json, closing_block, ledger_complete, frozen_at, supersedes) VALUES ('2026-w41', ?, 64000000, 1, ?, NULL)"
    )
      .bind(
        JSON.stringify({
          week: '2026-w41', close_time: '2026-10-10T00:00:00.000Z', read_at_block: 64_000_000, read_at_time: asOfTime, frozen_at: asOfTime,
          ledger_complete: true, sentence: 'Not enough history yet to compare supply week over week.',
          aggregates: { total_usd: 0, priced_tokens: 0, measured_7d: 0, grew_7d: 0, shrank_7d: 0, flat_7d: 0, top_growing: [], top_shrinking: [] },
          tokens: JSON.parse(json).tokens,
        }),
        asOfTime
      )
      .run();
  });

  // Success surfaces.
  it.each([
    ['GET /', 'https://x/'],
    ['GET /tokens.csv', 'https://x/tokens.csv'],
    ['GET /reports', 'https://x/reports'],
    ['GET /reports/{week}', 'https://x/reports/2026-w41'],
    ['GET /reports/{week}.csv', 'https://x/reports/2026-w41.csv'],
    ['GET /reports/{unpublished week}', 'https://x/reports/2026-w30'],
    ['GET /t/{ticker}', `https://x/t/${REAL_TICKER}`],
    ['GET /t/{ticker}/series.csv', `https://x/t/${REAL_TICKER}/series.csv`],
    ['GET /t/{ticker}/verify.sh', `https://x/t/${REAL_TICKER}/verify.sh`],
    ['GET /t/{impostor address}', `https://x/t/${REAL_IMPOSTOR_ADDRESS}`],
    ['GET /health', 'https://x/health'],
    ['GET /v1/address/{registry address}', 'https://x/v1/address/0x232b8ed6377be97813853b0ac104c4cda8378d1b'],
    ['GET /v1/address/{look-alike address}', `https://x/v1/address/${REAL_IMPOSTOR_ADDRESS}`],
    ['GET /v1/address/{unlisted address}', 'https://x/v1/address/0x1111111111111111111111111111111111111111'],
    ['GET /v1/address/{malformed}', 'https://x/v1/address/nope'],
    ['GET /docs', 'https://x/docs'],
    ['GET /methodology', 'https://x/methodology'],
    ['GET /search', `https://x/search?q=${REAL_TICKER}`],
  ])('%s sends nothing internal', async (label, url) => {
    const res = await app.fetch(new Request(url), env);
    assertResponseClean(label, res, await res.text());
  });

  // The sweep above is only as good as its seeding: the rebuilt page and the CSV must have real content.
  it('the seeded token page and CSV carry the checklist and a data line', async () => {
    const page = await (await app.fetch(new Request(`https://x/t/${REAL_TICKER}`), env)).text();
    expect(page).toContain('Checklist');
    const csv = (await (await app.fetch(new Request(`https://x/t/${REAL_TICKER}/series.csv`), env)).text()).trim().split('\r\n');
    expect(csv.length).toBeGreaterThan(1);
    expect(csv[1]).toMatch(/^2026-10-05,/);
    const script = await (await app.fetch(new Request(`https://x/t/${REAL_TICKER}/verify.sh`), env)).text();
    expect(script).toContain("compare 'totalSupply()'");
  });

  it('the methodology page renders real content, not an empty shell', async () => {
    const page = await (await app.fetch(new Request('https://x/methodology'), env)).text();
    expect(page).toContain('id="full-history-reconciliation"');
    expect(page).toContain('every mint minus every burn in the ledger');
    expect(page).toContain('does not reconcile');
    expect(page).not.toMatch(/\*\*|`/);
  });

  it('the seeded report routes render real content, not an empty state', async () => {
    const list = await (await app.fetch(new Request('https://x/reports'), env)).text();
    expect(list).toContain('/reports/2026-w41');
    const page = await (await app.fetch(new Request('https://x/reports/2026-w41'), env)).text();
    expect(page).toContain('Weekly report 2026-w41');
    expect(page).toContain('/t/ADBE');
    const csv = (await (await app.fetch(new Request('https://x/reports/2026-w41.csv'), env)).text()).trim().split('\r\n');
    expect(csv.length).toBe(2);
    expect(csv[1].startsWith('ADBE,')).toBe(true);
    const none = await (await app.fetch(new Request('https://x/reports/2026-w30'), env)).text();
    expect(none).toContain('Not published');
  });

  // Error surfaces — where internal detail leaks in most systems, and where no rendering test looks.
  it('a 404 for an unknown ticker sends nothing internal', async () => {
    const res = await app.fetch(new Request('https://x/t/ZZZZNOTATICKER'), env);
    expect(res.status).toBe(404);
    assertResponseClean('404', res, await res.text());
  });

  it('a 404 for an impossible report name, page and CSV, sends nothing internal', async () => {
    for (const url of ['https://x/reports/2026-w54', 'https://x/reports/2026-w54.csv', 'https://x/reports/2026-w30.csv']) {
      const res = await app.fetch(new Request(url), env);
      expect(res.status).toBe(404);
      assertResponseClean(url, res, await res.text());
    }
  });

  it('a 402 on an unpaid paid route sends nothing internal', async () => {
    const res = await app.fetch(new Request(`https://x/api/v1/token/${REAL_TICKER}`), { ...env, PAY_TO_ADDRESS: PAY_TO_ADDRESS_FIXTURE });
    expect(res.status).toBe(402);
    assertResponseClean('402', res, await res.text());
  });

  // The 400s: through the live app the gate answers 402 before any handler validates input, so
  // these drive the gate-free handler app, the same error-producing code.
  it.each([
    ['400 malformed cursor', 'https://x/api/v1/token/ADBE/events?cursor=not-base64'],
    ['400 missing block', 'https://x/api/v1/snapshot/ADBE'],
  ])('%s sends nothing internal', async (label, url) => {
    const res = await paidRoutesApp.fetch(new Request(url), env);
    expect(res.status).toBe(400);
    assertResponseClean(label, res, await res.text());
  });

  it('a 503 from the kill switch sends nothing internal', async () => {
    const res = await app.fetch(new Request('https://x/'), { ...env, PUBLIC_ENABLED: '0' });
    expect(res.status).toBe(503);
    assertResponseClean('503', res, await res.text());
  });

  // The gate has to be able to fail, or it proves nothing.
  it.skipIf(LOCAL_NEEDLES === null)(LOCAL_NEEDLES === null ? IDENTITY_SKIP_REASON : 'has identity needles to look for', () => {
    expect(IDENTITY_NEEDLES.length).toBeGreaterThan(1);
  });

  it('the gate itself detects a planted leak', () => {
    expect(() => assertClean('planted', `internal note: ${IDENTITY_NEEDLES[0]} wrote this`)).toThrow();
    expect(() => assertClean('planted', `see ${b64('VGFzayA3')} for context`)).toThrow();
    expect(() => assertClean('planted', 'described in task-7-report.md')).toThrow();
  });
});

/**
 * The per-client request limiter. These drive OUR handling of the binding's verdict — a stub
 * standing in for the platform counter — rather than trying to prove Cloudflare counts correctly,
 * which is not ours to test and would need a hundred real requests to observe.
 */
describe('per-client rate limiting on the free surface', () => {
  const denying = { limit: async () => ({ success: false }) };
  const allowing = { limit: async () => ({ success: true }) };

  beforeEach(async () => {
    // `/health` reads real tables, so this block needs its own schema and a fresh-enough row —
    // seeded relative to now, never as a fixed literal, so it cannot age past the freshness
    // threshold and start failing on a later date.
    await applySchema(env.DB);
    const fresh = new Date(Date.now() - 5 * 60_000).toISOString();
    await env.DB.prepare("INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 64000000, '0xaa', ?)").bind(fresh).run();
    await env.DB.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, '0xabc', 'ADBE', 18, 'treasury', '[]')").run();
    await env.DB.prepare("INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (1, ?, 64000000, '0xaa', '100', 1)").bind(fresh).run();
    await env.DB.prepare("INSERT INTO ticks (ts, ok, anchor_block, note) VALUES (?, 1, 64000000, '')").bind(fresh).run();
  });

  it('a refused client gets 429 + Retry-After and reads no D1', async () => {
    const res = await app.fetch(new Request('https://x/health'), { ...env, PUBLIC_LIMITER: denying });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    assertResponseClean('429', res, await res.text());
  });

  it('an allowed client passes straight through', async () => {
    const res = await app.fetch(new Request('https://x/health'), { ...env, PUBLIC_LIMITER: allowing });
    expect(res.status).toBe(200);
  });

  it('an unpaid request to a paid route is never rate-limited — it gets the 402 (a paying one is: x402-v2.test.ts)', async () => {
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE'), {
      ...env,
      PUBLIC_LIMITER: denying,
      PAY_TO_ADDRESS: PAY_TO_ADDRESS_FIXTURE,
    });
    expect(res.status).toBe(402); // the payment gate answers, not the limiter
  });

  it('a paid route is never rate-limited by free traffic: its paying requests have their own budget', async () => {
    // One budget per key, as the platform counter keeps one per key and period.
    const used = new Map<string, number>();
    const perKey = { limit: async ({ key }: { key: string }) => { const n = (used.get(key) ?? 0) + 1; used.set(key, n); return { success: n <= 1 }; } };
    const e = { ...env, PUBLIC_LIMITER: perKey, PAY_TO_ADDRESS: PAY_TO_ADDRESS_FIXTURE };
    const ip = { 'cf-connecting-ip': '192.0.2.44' };
    // A 404 (never cached, so every one reaches the limiter).
    expect((await app.fetch(new Request('https://x/no-such-page', { headers: ip }), e)).status).toBe(404);
    expect((await app.fetch(new Request('https://x/no-such-page', { headers: ip }), e)).status).toBe(429);
    // The same client now pays (an invalid payment, refused by the gate before any /verify): the gate
    // answers, not the limiter.
    const res = await app.fetch(new Request('https://x/api/v1/token/ADBE', { headers: { ...ip, 'PAYMENT-SIGNATURE': 'e30=' } }), e);
    expect(res.status).toBe(402);
  });

  it('a deployment without the binding still serves', async () => {
    const res = await app.fetch(new Request('https://x/health'), { ...env, PUBLIC_LIMITER: undefined });
    expect(res.status).toBe(200);
  });
});
