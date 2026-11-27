import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, numberToHex, encodeFunctionData, parseAbi, padHex, toHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import worker, { __resetTokensSeededForTests, __isTokensSeededForTests } from '../src/index.js';
import { runTickFast } from './runtick-helper.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import type { Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';

/**
 * Production incident fix: `seedTokens` (a `REGISTRY.length`-row UPSERT) used to be called
 * directly and unconditionally on every `runTick` AND every `/__ingest*` request — REGISTRY is a
 * compiled-in constant, static for an isolate's whole life, so this was pure waste. It burned
 * through D1 free tier's 100k-rows/day WRITE budget in one day once the `/__ingest` relay started
 * polling (63,091 upsert calls, 63,313 rows written). Fix: `ensureTokenIdByAddr` (index.ts) —
 * both `runTick` and `buildTokenByAddr` now go through it — writes only on the first call in a
 * given isolate (`tokensSeeded` flag) or when a fresh SELECT comes up short of REGISTRY.length
 * (bootstrap edge). These tests prove BOTH call paths respect that gate, and that a genuine
 * shortfall (DB cleared without resetting the flag) still self-heals via a real re-seed.
 *
 * `__resetTokensSeededForTests()` (index.ts, test-only export) resets the module-level flag —
 * needed because it's a per-isolate/per-worker-process flag, not reset by `resetDb()` alone, and
 * earlier tests (in this file or elsewhere, if the pool-workers runtime reuses one worker process
 * across test files) may have already set it to `true`.
 */

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
}

const erc20 = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);
const u256 = (n: bigint) => padHex(toHex(n), { size: 32 });
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const totalSupplySelector = encodeFunctionData({ abi: erc20, functionName: 'totalSupply' }).slice(0, 10).toLowerCase();
const BALANCE_OF_SELECTOR = encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [ZERO_ADDR as `0x${string}`] })
  .slice(0, 10)
  .toLowerCase();

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) {
    await env.DB.exec(stmt);
  }
  // events_buckets/public_token_summary/public_site_snapshot must be cleared BEFORE
  // 'tokens' (all but the last FK-reference it) — this file's runTickFast calls now also drive
  // step 6b's materializer pass, which populates the first two on every tick.
  for (const table of [
    'events_buckets',
    'public_token_summary',
    'public_site_snapshot',
    'token_history_proof',
    'token_days',
    'public_token_series',
    'tokens',
    'cursors',
    'events',
    'balance_snapshots',
    'anomalies',
    'integrity_incidents',
    'gaps',
    'ticks',
    'alerts_outbox',
    'ingest_dirty',
    'dirty_watermarks',
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

async function seedCursor(lastBlock: bigint, lastBlockHash: string) {
  await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(Number(lastBlock), lastBlockHash, new Date().toISOString())
    .run();
}

/** Counts calls to the token upsert statement specifically (`seedTokens`' per-token
 * `INSERT INTO tokens ... ON CONFLICT`) — the exact write this whole fix exists to gate. Wraps
 * `env.DB.prepare` for the duration; always call `uninstall()`, even on failure. */
function countTokenUpsertCalls(): { count: () => number; uninstall: () => void } {
  const original = env.DB.prepare.bind(env.DB);
  let calls = 0;
  (env.DB as any).prepare = (sql: string) => {
    if (sql.includes('INSERT INTO tokens')) calls += 1;
    return original(sql);
  };
  return {
    count: () => calls,
    uninstall: () => {
      (env.DB as any).prepare = original;
    },
  };
}

/** Pre-seeds an existing baseline snapshot for EVERY real REGISTRY token (one `db.batch()`) so an
 * off-hour tick's `takeSnapshots` needs-baseline gate skips all 192 — this test's job is the
 * token-seeding write budget, not snapshot/detector correctness, so minimizing that D1/RPC volume
 * keeps it fast and avoids this sandbox's documented D1-volume flakiness (see tick.test.ts's own
 * PRE-SEEDING NOTE). Requires `tokens` rows to already exist (FK), hence the direct `seedTokens`
 * call first — `__resetTokensSeededForTests()` afterward puts the module flag back to a known
 * `false` state for the test to actually exercise, regardless of this setup step.
 */
async function preseedAllBaselines(pastTs: string): Promise<void> {
  const tokenIdByAddr = await seedTokens(env.DB);
  // Also stamps last_snapshot_ts (same batch) — takeSnapshots' needs-baseline
  // gate now reads that denormalized column instead of MAX(ts), so this fixture must carry it
  // too or every pre-seeded token would look never-snapshotted again.
  const statements = REGISTRY.flatMap((e) => {
    const id = tokenIdByAddr.get(e.address)!;
    return [
      env.DB
        .prepare(
          `INSERT INTO balance_snapshots
             (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
           VALUES (?, ?, 1, ?, NULL, '0', NULL, 1, 1)`
        )
        .bind(id, pastTs, hash('preseed-' + id)),
      env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(pastTs, id),
    ];
  });
  await env.DB.batch(statements);
}

const OFF_HOUR = '2026-09-03T14:37:00.000Z';
// snapshots.ts's due gate is now per-token snapshot AGE (HOURLY_STALE_MS=55min),
// not a wall-clock cron slot — PAST_TS must stay RECENT relative to the nowIso values this file's
// tests actually use (OFF_HOUR, and 10 minutes later) so preseedAllBaselines keeps every token
// correctly not-due, matching this file's own documented intent ("off-hour tick's takeSnapshots
// needs-baseline gate skips all 192" — a stale PAST_TS would defeat that entirely).
const PAST_TS = '2026-09-03T14:27:00.000Z'; // 10 minutes before OFF_HOUR

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    RH_RPC: 'https://unused.invalid',
    ALCHEMY_KEY: undefined,
    ANCHOR_MODE: 'alchemy-finalized',
    TELEGRAM_BOT_TOKEN: undefined,
    TELEGRAM_CHAT_ID: undefined,
    DEBUG_TRIGGER_TOKEN: undefined,
    ...overrides,
  };
}

describe('token registry seeding write-budget guard (production incident fix) — runTick path', () => {
  const ANCHOR_NUM = 9_500_000n;
  const ANCHOR_HASH = hash('budget-anchor');

  beforeEach(async () => {
    await resetDb();
    await preseedAllBaselines(PAST_TS);
    await seedCursor(ANCHOR_NUM, ANCHOR_HASH); // == anchor.number -> ingest() is a no-op, no getLogs mock needed
    __resetTokensSeededForTests();
  });

  /** Every token already has a baseline (off-hour, nothing due) and the cursor sits exactly at
   * the anchor (ingest() no-ops) — the ONLY RPC traffic a tick built this way needs is the anchor
   * read itself (getBlock finalized on `pinned`). */
  function buildAnchorOnlyClients(): Clients {
    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe' || tag === 'finalized') return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
              throw new Error(`unexpected eth_getBlockByNumber tag: ${JSON.stringify(params)}`);
            }
            throw new Error(`unmocked method (nothing due, nothing to ingest): ${method}`);
          },
        },
        { retryCount: 0 }
      ),
    });
    return { pinned, logs: pinned };
  }

  it('first runTick call in a fresh isolate writes the full registry once; a second call in the SAME isolate writes nothing', async () => {
    const clients = buildAnchorOnlyClients();

    const spy1 = countTokenUpsertCalls();
    const first = await runTickFast(env.DB, clients, testEnv(), '2026-09-03T14:37:00.000Z');
    spy1.uninstall();
    expect(first.ok).toBe(true);
    expect(spy1.count()).toBe(REGISTRY.length); // first call this isolate -> real seed

    const spy2 = countTokenUpsertCalls();
    const second = await runTickFast(env.DB, clients, testEnv(), '2026-09-03T14:47:00.000Z');
    spy2.uninstall();
    expect(second.ok).toBe(true);
    expect(spy2.count()).toBe(0); // second call, same isolate -> gated, no write at all
  }, 60_000);

  /** Answers getBlock (same as buildAnchorOnlyClients) AND eth_call with generic values — needed
   * for the bootstrap-edge test below, where clearing `tokens` also has to clear the
   * `balance_snapshots` rows that reference it (FK), which makes every token "due" again and
   * re-exercises takeSnapshots' real (BOOTSTRAP_BATCH_TOKENS-capped) bootstrap path. */
  function buildAnchorAndGenericCallClient(): Clients {
    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe' || tag === 'finalized') return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
              throw new Error(`unexpected eth_getBlockByNumber tag: ${JSON.stringify(params)}`);
            }
            if (method !== 'eth_call') throw new Error(`unmocked method: ${method}`);
            const selector = (params[0].data as string).slice(0, 10).toLowerCase();
            if (selector === totalSupplySelector) return u256(1000n);
            if (selector === BALANCE_OF_SELECTOR) return u256(0n);
            throw new Error('execution reverted'); // multiplier: legitimate "no multiplier" for every token here
          },
        },
        { retryCount: 0 }
      ),
    });
    return { pinned, logs: pinned };
  }

  it('bootstrap-edge fallback: if the tokens table is cleared without resetting the flag, the next call still re-seeds', async () => {
    const warmupClients = buildAnchorOnlyClients();

    const warmup = countTokenUpsertCalls();
    await runTickFast(env.DB, warmupClients, testEnv(), '2026-09-03T14:37:00.000Z');
    warmup.uninstall();

    // Simulate a genuine shortfall WITHOUT resetting the module flag (unlike the other tests
    // here) — this is the scenario the row-count check exists for, not the flag alone.
    // balance_snapshots/events_buckets/public_token_summary must go first (all three FK-reference
    // tokens — the latter two populated by the warmup tick's own step 6b materializer pass);
    // clearing balance_snapshots also means every token is "due" again on the next
    // tick, which is why this test's client (unlike buildAnchorOnlyClients) also answers eth_call.
    await env.DB.exec('DELETE FROM balance_snapshots');
    await env.DB.exec('DELETE FROM events_buckets');
    await env.DB.exec('DELETE FROM public_token_summary');
    await env.DB.exec('DELETE FROM token_history_proof');
    await env.DB.exec('DELETE FROM token_days');
    await env.DB.exec('DELETE FROM public_token_series');
    await env.DB.exec('DELETE FROM token_history_proof');
    await env.DB.exec('DELETE FROM token_days');
    await env.DB.exec('DELETE FROM public_token_series');
    await env.DB.exec('DELETE FROM tokens');

    const spy = countTokenUpsertCalls();
    // runTickFast (test helper) defaults sleepFn to a no-op — every
    // token is due here (bootstrap path, up to BOOTSTRAP_BATCH_TOKENS=40 processed), which would
    // otherwise add ~4.5s of real staggering pauses.
    const result = await runTickFast(env.DB, buildAnchorAndGenericCallClient(), testEnv(), '2026-09-03T14:47:00.000Z');
    spy.uninstall();
    expect(result.ok).toBe(true);
    expect(spy.count()).toBe(REGISTRY.length); // short of REGISTRY.length -> falls through to a real re-seed
  }, 60_000); // every token is "due" again post-clear (BOOTSTRAP_BATCH_TOKENS-capped bootstrap pass) — slower under full-suite D1 load, same headroom other bootstrap-path tests in this suite use
});

describe('token registry seeding write-budget guard (production incident fix) — /__ingest* hot path', () => {
  const RH_RPC_URL = 'https://rpc.token-seed-budget-test.invalid/';
  const ALCHEMY_KEY = 'token-seed-budget-test-key';
  const ALCHEMY_URL = `https://robinhood-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;
  const ANCHOR_NUM_HTTP = 9_600_100;
  const TOKEN = 'token-seed-budget-test-shared-secret';

  function hexOf(n: number): string {
    return '0x' + n.toString(16);
  }

  function answerRpc(body: { id: unknown; method: string; params: unknown[] }) {
    const { id, method, params } = body;
    if (method === 'eth_getBlockByNumber') {
      const tag = params[0];
      if (tag === 'safe' || tag === 'finalized') {
        return { jsonrpc: '2.0', id, result: { number: hexOf(ANCHOR_NUM_HTTP), hash: hash('budget-http-anchor') } };
      }
      return { jsonrpc: '2.0', id, error: { code: -32000, message: `unexpected tag: ${JSON.stringify(params)}` } };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `unmocked method: ${method}` } };
  }

  function installRpcMock(): () => void {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (!url.startsWith(RH_RPC_URL) && !url.startsWith(ALCHEMY_URL)) return original(input as RequestInfo, init);
      const parsed = JSON.parse((init?.body as string) ?? '{}');
      const payload = Array.isArray(parsed) ? parsed.map(answerRpc) : answerRpc(parsed);
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }

  function fakeCtx(): ExecutionContext {
    return { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  }

  function relayEnv(): Env {
    return {
      DB: env.DB,
      RH_RPC: RH_RPC_URL,
      ALCHEMY_KEY,
      ANCHOR_MODE: 'alchemy-finalized',
      TELEGRAM_BOT_TOKEN: undefined,
      TELEGRAM_CHAT_ID: undefined,
      DEBUG_TRIGGER_TOKEN: TOKEN,
    };
  }

  beforeEach(async () => {
    await resetDb();
    await seedCursor(9_000_000n, hash('budget-http-cursor-behind')); // below ANCHOR_NUM_HTTP -> GET reaches buildTokenByAddr
    __resetTokensSeededForTests();
  });

  it('GET /__ingest/next: first call in a fresh isolate writes the full registry once (buildTokenByAddr); a second call writes nothing', async () => {
    const uninstall = installRpcMock();
    try {
      const spy1 = countTokenUpsertCalls();
      const first = await worker.fetch(
        new Request('https://worker.test/__ingest/next', { headers: { Authorization: `Bearer ${TOKEN}` } }),
        relayEnv(),
        fakeCtx()
      );
      spy1.uninstall();
      expect(first.status).toBe(200);
      expect(spy1.count()).toBe(REGISTRY.length);

      const spy2 = countTokenUpsertCalls();
      const second = await worker.fetch(
        new Request('https://worker.test/__ingest/next', { headers: { Authorization: `Bearer ${TOKEN}` } }),
        relayEnv(),
        fakeCtx()
      );
      spy2.uninstall();
      expect(second.status).toBe(200);
      expect(spy2.count()).toBe(0); // the exact regression this incident was about: no write on the hot path
    } finally {
      uninstall();
    }
  }, 60_000);

  // The code path is safe by inspection (tokensSeeded is only set AFTER `await seedTokens(db)` resolves, so a throw from it can't reach that assignment), but
  // no test pinned the scenario — and it's exactly the path a fresh D1-write-budget reset
  // exercises first: the very next call after budget resets, mid-outage-adjacent.
  it('a seed write failure (simulated D1 write-budget exhaustion) fails GET /__ingest/next cleanly (503, never an uncaught exception), leaves tokensSeeded UNSET, and the next call — once D1 writes work again — seeds for real and only then sets the flag', async () => {
    const uninstallRpc = installRpcMock();
    const originalBatch = env.DB.batch.bind(env.DB);
    let batchCalls = 0;
    (env.DB as any).batch = async (statements: any[]) => {
      batchCalls += 1;
      if (batchCalls === 1) {
        // seedTokens' own upsert batch is the FIRST db.batch call in this whole request (the
        // cursor read is a plain .first(), not a batch) — this throws exactly there.
        throw new Error('simulated D1 write-budget exhausted');
      }
      return originalBatch(statements);
    };

    try {
      // (a) the failed write must not escape as a raw exception — handleIngestNext's safety net
      // converts it to a clean 503.
      const failedResponse = await worker.fetch(
        new Request('https://worker.test/__ingest/next', { headers: { Authorization: `Bearer ${TOKEN}` } }),
        relayEnv(),
        fakeCtx()
      );
      expect(failedResponse.status).toBe(503);
      const failedBody = (await failedResponse.json()) as { error: string };
      expect(failedBody.error).toMatch(/simulated D1 write-budget exhausted/);

      // (b) the flag must NOT be left set after a failed write — checked directly, not inferred.
      expect(__isTokensSeededForTests()).toBe(false);
      const countAfterFailure = (await env.DB.prepare('SELECT COUNT(*) as c FROM tokens').first()) as any;
      expect(countAfterFailure.c).toBe(0); // the failed batch wrote nothing

      // (c) once D1 writes work again (originalBatch, from batchCalls 2 onward), the next call
      // performs the real seed and only THEN sets the flag.
      const spy = countTokenUpsertCalls();
      const secondResponse = await worker.fetch(
        new Request('https://worker.test/__ingest/next', { headers: { Authorization: `Bearer ${TOKEN}` } }),
        relayEnv(),
        fakeCtx()
      );
      spy.uninstall();
      expect(secondResponse.status).toBe(200);
      expect(spy.count()).toBe(REGISTRY.length); // a genuine re-seed, not skipped
      expect(__isTokensSeededForTests()).toBe(true); // set only now, after a successful write

      const countAfterSuccess = (await env.DB.prepare('SELECT COUNT(*) as c FROM tokens').first()) as any;
      expect(countAfterSuccess.c).toBe(REGISTRY.length);
    } finally {
      (env.DB as any).batch = originalBatch;
      uninstallRpc();
    }
  }, 60_000);
});
