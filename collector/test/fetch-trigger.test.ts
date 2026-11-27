import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { encodeFunctionData, parseAbi, padHex, toHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import worker from '../src/index.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import type { Env } from '../src/env.js';

/**
 * Guarded manual-trigger endpoint (`POST /__tick`), HTTP-layer contract:
 *   - unset `DEBUG_TRIGGER_TOKEN`, wrong token, and any other route/method -> bare 404 (never 401/403, which
 *     would distinguish it from a missing route).
 *   - a correct token drives a real tick (`runProductionTick`, the function `scheduled()` uses) and returns
 *     its result as JSON.
 *
 * The 200 test mocks the JSON-RPC layer (`globalThis.fetch`, which viem's `http()` transport calls) rather
 * than injecting `Clients`, because the `fetch` handler builds its own via `makeClients(env)`.
 * The mock answers both endpoints `makeClients` builds: RH_RPC_URL and the Alchemy URL for ALCHEMY_KEY.
 */

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const erc20 = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);
const u256 = (n: bigint) => padHex(toHex(n), { size: 32 });
const totalSupplySelector = encodeFunctionData({ abi: erc20, functionName: 'totalSupply' }).slice(0, 10).toLowerCase();
const BALANCE_OF_SELECTOR = encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [ZERO_ADDR as `0x${string}`] })
  .slice(0, 10)
  .toLowerCase();

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
}

const RH_RPC_URL = 'https://rpc.fetch-trigger-test.invalid/';
const ALCHEMY_KEY = 'fetch-trigger-test-key';
const ALCHEMY_URL = `https://robinhood-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;
const ANCHOR_NUM = 9_100_000;
// The handler's nowIso is the real `new Date()`, so the test pins system time with `vi.setSystemTime`. The
// due-gate is per-token snapshot age (HOURLY_STALE_MS=55min): the pre-seeded snapshots must be recent
// relative to FIXED_NOW, else every registry token is due and the 192-token detector loop exceeds what this
// pool-workers D1 session sustains (see tick.test.ts).
const FIXED_NOW = new Date('2026-09-02T14:37:00.000Z');
const PAST_TS = '2026-09-02T14:27:00.000Z'; // 10 minutes before FIXED_NOW

const TOKEN = 'fetch-trigger-test-shared-secret';

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) {
    await env.DB.exec(stmt);
  }
  // These tests drive real ticks through worker.fetch, which a grep for direct runTick/writeChunk calls would
  // miss; without clearing, ingest_dirty/dirty_watermarks rows would leak between tests. events_buckets and
  // public_token_summary reference tokens(id) and are populated by step 6b, so clear them before 'tokens'.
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

/**
 * Pre-seeds a baseline snapshot for every REGISTRY token except the first two, as in tick.test.ts: with
 * an empty `balance_snapshots` all 192 tokens are due, and even with BOOTSTRAP_BATCH_TOKENS=40 the
 * detector loop's D1 round trips fail with "Network connection lost" when run after the rest of the
 * suite. Two un-seeded tokens keep the tick real (ingest bootstrap, takeSnapshots, R0/R1-R5 all run) at
 * small D1 volume.
 */
async function preseedAllButFirstTwo(): Promise<void> {
  const tokenIdByAddr = await seedTokens(env.DB);
  const skip = new Set(REGISTRY.slice(0, 2).map((e) => e.address));
  // Also stamps last_snapshot_ts, which takeSnapshots' needs-baseline gate reads.
  const statements = REGISTRY.filter((e) => !skip.has(e.address)).flatMap((e) => {
    const id = tokenIdByAddr.get(e.address)!;
    return [
      env.DB
        .prepare(
          `INSERT INTO balance_snapshots
             (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
           VALUES (?, ?, 1, ?, NULL, '0', NULL, 1, 1)`
        )
        .bind(id, PAST_TS, hash('preseed')),
      env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind(PAST_TS, id),
    ];
  });
  await env.DB.batch(statements);
}

/** `fetch()` only `void ctx`s its 3rd argument, so a minimal stub is enough. */
function fakeCtx(): ExecutionContext {
  return { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
}

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    RH_RPC: RH_RPC_URL,
    ALCHEMY_KEY,
    ANCHOR_MODE: 'alchemy-finalized',
    TELEGRAM_BOT_TOKEN: undefined,
    TELEGRAM_CHAT_ID: undefined,
    DEBUG_TRIGGER_TOKEN: undefined,
    ...overrides,
  };
}

interface RpcBody {
  id: unknown;
  method: string;
  params: unknown[];
}
interface RpcReply {
  jsonrpc: '2.0';
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * Answers exactly the JSON-RPC calls these tests produce.
 *
 * For `/__tick`: a fresh cursor makes `ingest` short-circuit on its bootstrap path with no `eth_getLogs`. That
 * leaves `eth_getBlockByNumber` (the finalized anchor) and a generic `eth_call` responder, the same shape as tick.test.ts's `buildGenericPinnedClient` but at the
 * JSON-RPC layer.
 *
 * For `/__probe`: `eth_blockNumber`/`eth_chainId`/`eth_getLogs`, in the same single or array request shape.
 */
function answerRpc(body: RpcBody): RpcReply {
  const { id, method, params } = body;
  if (method === 'eth_getBlockByNumber') {
    const tag = params[0];
    if (tag === 'finalized') {
      return { jsonrpc: '2.0', id, result: { number: '0x' + ANCHOR_NUM.toString(16), hash: hash('fetch-trigger-finalized') } };
    }
    return { jsonrpc: '2.0', id, error: { code: -32000, message: `unexpected eth_getBlockByNumber tag: ${JSON.stringify(params)}` } };
  }
  if (method === 'eth_call') {
    const data = (params[0] as { data?: string } | undefined)?.data ?? '';
    const selector = data.slice(0, 10).toLowerCase();
    if (selector === totalSupplySelector) return { jsonrpc: '2.0', id, result: u256(1_000n) };
    if (selector === BALANCE_OF_SELECTOR) return { jsonrpc: '2.0', id, result: u256(0n) };
    // Multiplier selector (or anything else): a legitimate "no multiplier" revert (code 3, as a real EVM
    // revert).
    return { jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted' } };
  }
  if (method === 'eth_blockNumber') return { jsonrpc: '2.0', id, result: '0x' + ANCHOR_NUM.toString(16) };
  if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: '0x1' };
  if (method === 'eth_getLogs') return { jsonrpc: '2.0', id, result: [] };
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `unmocked method in fetch-trigger test: ${method}` } };
}

/** Installs a `globalThis.fetch` interceptor scoped to `RH_RPC_URL` and `ALCHEMY_URL`; everything else passes
 * through untouched. Returns an uninstall function — always call it, even on failure. */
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

describe('fetch handler — guarded manual tick trigger (/__tick)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('unset DEBUG_TRIGGER_TOKEN -> 404 whatever Authorization header is sent', async () => {
    const request = new Request('https://worker.test/__tick', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const response = await worker.fetch(request, testEnv({ DEBUG_TRIGGER_TOKEN: undefined }), fakeCtx());

    expect(response.status).toBe(404);
    const ticksCount = (await env.DB.prepare('SELECT COUNT(*) as n FROM ticks').first()) as { n: number };
    expect(ticksCount.n).toBe(0); // never reached the tick path
  });

  it('wrong token -> 404', async () => {
    const request = new Request('https://worker.test/__tick', {
      method: 'POST',
      headers: { Authorization: 'Bearer not-the-configured-token' },
    });
    const response = await worker.fetch(request, testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());

    expect(response.status).toBe(404);
    const ticksCount = (await env.DB.prepare('SELECT COUNT(*) as n FROM ticks').first()) as { n: number };
    expect(ticksCount.n).toBe(0);
  });

  it('missing Authorization header -> 404', async () => {
    const request = new Request('https://worker.test/__tick', { method: 'POST' });
    const response = await worker.fetch(request, testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());

    expect(response.status).toBe(404);
  });

  it('any other route or method -> 404, even with a correct token', async () => {
    const configuredEnv = testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN });

    const wrongPath = new Request('https://worker.test/__tick/other', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const r1 = await worker.fetch(wrongPath, configuredEnv, fakeCtx());
    expect(r1.status).toBe(404);

    const wrongMethod = new Request('https://worker.test/__tick', {
      method: 'GET',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const r2 = await worker.fetch(wrongMethod, configuredEnv, fakeCtx());
    expect(r2.status).toBe(404);
  });

  it('correct token -> 200 with the tick result shape, having actually run a real tick (mocked chain clients)', async () => {
    await preseedAllButFirstTwo();
    const uninstallRpcMock = installRpcMock();
    // toFake: ['Date'] only: faking setTimeout would hang viem's batch scheduler and the sleep()-based retry
    // pacing in chain.ts/ingest.ts, which this test never advances.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_NOW);
    try {
      const request = new Request('https://worker.test/__tick', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const response = await worker.fetch(request, testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('application/json');
      const body = (await response.json()) as {
        ok: boolean;
        durationMs: number;
        subrequests: number;
        rowsWritten: number;
        note: string;
      };

      expect(Object.keys(body).sort()).toEqual(['durationMs', 'note', 'ok', 'rowsWritten', 'subrequests']);
      expect(typeof body.ok).toBe('boolean');
      expect(typeof body.durationMs).toBe('number');
      expect(typeof body.subrequests).toBe('number');
      expect(typeof body.rowsWritten).toBe('number');
      expect(typeof body.note).toBe('string');

      // A first-ever tick (no cursor row) through the real makeClients(env) + runTick wiring and the
      // 192-entry REGISTRY: ingest's bootstrap path fires, then takeSnapshots baselines the two tokens left
      // un-seeded by preseedAllButFirstTwo.
      expect(body.ok).toBe(true);
      expect(body.note).toMatch(/cursor initialized this tick/);
      expect(body.note).toMatch(/snapshots written=2 errors=0/);
      expect(body.note).toMatch(/detectors ran for 2 token/);

      const tickRows = ((await env.DB.prepare('SELECT * FROM ticks ORDER BY id').all()).results ?? []) as Array<{
        ok: number;
        duration_ms: number;
        rows_written: number;
      }>;
      // ingest's bootstrap path writes one ticks row (id=1) and runTick its final row (id=2).
      expect(tickRows.length).toBe(2);
      const finalTick = tickRows[tickRows.length - 1];
      expect(finalTick.ok).toBe(1);
      expect(finalTick.duration_ms).toBe(body.durationMs);
      expect(finalTick.rows_written).toBe(body.rowsWritten);
    } finally {
      vi.useRealTimers();
      uninstallRpcMock();
    }
  }, 60_000);
});

/**
 * `/__probe`: a diagnostic for ingest stalling with "Cannot read properties of undefined (reading 'error')"
 * (suspected non-JSON edge response breaking viem's batch-response mapping). The guard is shared with
 * `/__tick` via `isAuthorized`, so only its firing is rechecked. The route touches no D1 state, so no
 * pre-seeding is needed.
 */
describe('fetch handler — guarded RPC diagnostics (/__probe)', () => {
  it('wrong token -> 404 (same guard as /__tick)', async () => {
    const request = new Request('https://worker.test/__probe', {
      method: 'POST',
      headers: { Authorization: 'Bearer not-the-configured-token' },
    });
    const response = await worker.fetch(request, testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());

    expect(response.status).toBe(404);
  });

  it('correct token -> 200 with all four probes present, each shaped {status, contentType, bodyHead, parsedOk}', async () => {
    const uninstallRpcMock = installRpcMock();
    try {
      const request = new Request('https://worker.test/__probe', {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const response = await worker.fetch(request, testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('application/json');
      const body = (await response.json()) as Record<
        string,
        { status?: number; contentType?: string | null; bodyHead?: string; parsedOk?: boolean; error?: string }
      >;

      expect(Object.keys(body).sort()).toEqual(['batch', 'logs-filtered', 'single', 'single-ua']);
      for (const key of ['single', 'batch', 'single-ua', 'logs-filtered']) {
        const probe = body[key];
        expect(probe.error).toBeUndefined();
        expect(probe.status).toBe(200);
        expect(probe.contentType).toBe('application/json');
        expect(typeof probe.bodyHead).toBe('string');
        expect(probe.bodyHead!.length).toBeLessThanOrEqual(160);
        expect(probe.parsedOk).toBe(true);
      }
    } finally {
      uninstallRpcMock();
    }
  });
});

/**
 * `POST /__alert-test` — delivery check for the alert path. Same guard as `/__tick`
 * (`isAuthorized`); this block confirms the guard fires for it, and that with a correct token the
 * test alert is queued and (when Telegram is configured) sent directly, even behind a backlog.
 */
describe('fetch handler — guarded alert delivery check (/__alert-test)', () => {
  beforeEach(async () => {
    await resetDb();
    await env.DB.exec('DELETE FROM alerts_outbox');
  });

  const post = (token: string | null) =>
    new Request('https://worker.test/__alert-test', {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });

  it('unset token, wrong token and missing header all return a bare 404 and queue nothing', async () => {
    for (const [e, req] of [
      [testEnv({ DEBUG_TRIGGER_TOKEN: undefined }), post(TOKEN)],
      [testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), post('not-the-configured-token')],
      [testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), post(null)],
    ] as const) {
      expect((await worker.fetch(req, e, fakeCtx())).status).toBe(404);
    }
    expect(((await env.DB.prepare('SELECT COUNT(*) as n FROM alerts_outbox').first()) as any).n).toBe(0);
  });

  it('without Telegram credentials it queues the alert, reports credentials:false and touches no network', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const response = await worker.fetch(post(TOKEN), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
    vi.unstubAllGlobals();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ credentials: false, delivered: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    const rows = ((await env.DB.prepare('SELECT alert_type, delivered FROM alerts_outbox').all()).results ?? []) as any[];
    expect(rows).toEqual([{ alert_type: 'ops_test', delivered: 0 }]);
  });

  it('with credentials it sends exactly the test row, even behind an older backlog, and marks it delivered', async () => {
    for (let i = 0; i < 8; i++) {
      await env.DB.prepare("INSERT INTO alerts_outbox (ts, severity, message, delivered) VALUES (?, 'review', ?, 0)")
        .bind(new Date().toISOString(), `backlog ${i}`)
        .run();
    }
    const fetchSpy = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const e = testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN, TELEGRAM_BOT_TOKEN: 'bot-token', TELEGRAM_CHAT_ID: 'chat' });
    const response = await worker.fetch(post(TOKEN), e, fakeCtx());
    vi.unstubAllGlobals();

    expect(await response.json()).toEqual({ credentials: true, delivered: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).text).toMatch(/^⚪ INFO · test alert from the pegproof collector/);
    const undelivered = ((await env.DB.prepare('SELECT COUNT(*) as n FROM alerts_outbox WHERE delivered = 0').first()) as any).n;
    expect(undelivered).toBe(8); // the backlog is untouched
  });
});
