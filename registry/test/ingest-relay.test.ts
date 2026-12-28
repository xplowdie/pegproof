import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { isTransientRpcErrorMessage, isTooManyLogsMessage, rpcCall, RPC_URL } from '../../collector/scripts/ingest-relay.mjs';

// The relay's own tick-lag guard (evaluateTickLagGuard/TICK_SKIP_LAG_CEILING_BLOCKS, formerly
// tested here) was REMOVED (collector/scripts/ingest-relay.mjs): the equivalent
// protection now lives uniformly in the worker's own runTick
// (collector/src/index.ts's TICK_INGEST_LAG_CEILING_BLOCKS, covered by
// collector/test/tick.test.ts), applied to every tick source instead of only ticks fired through
// this relay. The relay's `--tick` POST fires unconditionally now — see
// collector/scripts/ingest-relay.mjs's own module doc comment (the `--tick` paragraph) for the
// full rationale.

describe('isTransientRpcErrorMessage (pure classifier)', () => {
  it('matches rate-limit-shaped messages', () => {
    expect(isTransientRpcErrorMessage('rate limit exceeded')).toBe(true);
    expect(isTransientRpcErrorMessage('Too Many Requests')).toBe(true);
    expect(isTransientRpcErrorMessage('node is temporarily unavailable, try again later')).toBe(true);
    expect(isTransientRpcErrorMessage('capacity exceeded')).toBe(true);
    expect(isTransientRpcErrorMessage('server overloaded')).toBe(true);
  });

  it('matches a gateway that could not reach its own backend', () => {
    expect(isTransientRpcErrorMessage('failed to call backend endpoint')).toBe(true);
  });

  it('does NOT match a deterministic "query impossible" message — the whole point of this finding', () => {
    expect(isTransientRpcErrorMessage('logs matched exceeds 10000')).toBe(false);
    expect(isTransientRpcErrorMessage('invalid params')).toBe(false);
    expect(isTransientRpcErrorMessage('method not found')).toBe(false);
  });

  it('handles undefined/empty gracefully (no throw, classified as non-transient)', () => {
    expect(isTransientRpcErrorMessage(undefined)).toBe(false);
    expect(isTransientRpcErrorMessage('')).toBe(false);
  });
});

describe('isTooManyLogsMessage (pure classifier)', () => {
  it('matches the exact production example', () => {
    expect(isTooManyLogsMessage('logs matched exceeds 10000')).toBe(true);
  });

  it('matches other common provider phrasings for the same condition', () => {
    expect(isTooManyLogsMessage('query returned more than 10000 results')).toBe(true);
    expect(isTooManyLogsMessage('too many results')).toBe(true);
  });

  it('does NOT match an unrelated deterministic error', () => {
    expect(isTooManyLogsMessage('invalid params')).toBe(false);
    expect(isTooManyLogsMessage('method not found')).toBe(false);
  });

  it('does NOT match a transient rate-limit message (the two classifiers are independent)', () => {
    expect(isTooManyLogsMessage('rate limit exceeded')).toBe(false);
  });
});

describe('rpcCall (transient/deterministic classification and retry policy)', () => {
  let originalFetch: typeof fetch;
  let calls: string[];

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    calls = [];
    vi.useFakeTimers();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  interface MockRpcResponse {
    status?: number;
    body?: unknown;
    networkError?: boolean;
  }

  /** Installs a fetch mock against RPC_URL that returns one scripted response per call, in
   *  order — an entry that is `{ networkError: true }` makes fetch() itself reject instead of
   *  resolving, reproducing a raw transport failure the way rpcCallOnce's own try/catch expects. */
  function mockRpc(responses: MockRpcResponse[]) {
    let i = 0;
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      const r = responses[Math.min(i, responses.length - 1)];
      i += 1;
      if (r.networkError) throw new Error('simulated network failure');
      return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
    }) as typeof fetch;
  }

  /**
   * Invokes `rpcCall`, always advancing fake timers generously afterward (covers BOTH `pace()`'s
   * own inter-call spacing — which, being module-level state, skips the wait only for the FIRST
   * chain call this whole test FILE ever makes, then applies to every later one regardless of
   * which test — and `rpcCall`'s own 5s transient-retry wait). Advancing timers past a wait that
   * was never scheduled is a harmless no-op, so this is safe to use uniformly for every call in
   * this describe block, not just the ones expected to actually retry.
   */
  async function call(method: string, params: unknown[]) {
    const promise = rpcCall(method, params);
    promise.catch(() => {}); // avoid a spurious "unhandled rejection" between creation and our own await below -- the caller still gets the real rejection via the returned promise
    await vi.advanceTimersByTimeAsync(6000);
    return promise;
  }

  it('a single successful call makes exactly one fetch, no retry', async () => {
    mockRpc([{ status: 200, body: { jsonrpc: '2.0', id: 1, result: '0xabc' } }]);
    const result = await call('eth_blockNumber', []);
    expect(result).toBe('0xabc');
    expect(calls).toHaveLength(1);
  });

  it('a transient failure (HTTP 429) then success on retry: waits and succeeds, exactly 2 calls', async () => {
    mockRpc([
      { status: 429, body: {} },
      { status: 200, body: { jsonrpc: '2.0', id: 1, result: '0xdef' } },
    ]);
    const result = await call('eth_blockNumber', []);
    expect(result).toBe('0xdef');
    expect(calls).toHaveLength(2);
  });

  it('two consecutive transient failures (429 then 5xx): soft-fails (chainSoftFail) after exactly 2 calls', async () => {
    mockRpc([
      { status: 429, body: {} },
      { status: 503, body: {} },
    ]);
    await expect(call('eth_blockNumber', [])).rejects.toMatchObject({ chainSoftFail: true });
    expect(calls).toHaveLength(2);
  });

  it('a gateway error in a JSON-RPC body (HTTP 200, -32000) is retried once, and soft-fails if it persists', async () => {
    const gatewayDown = { status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'failed to call backend endpoint' } } };
    mockRpc([gatewayDown, { status: 200, body: { jsonrpc: '2.0', id: 1, result: [] } }]);
    await expect(call('eth_getLogs', [{}])).resolves.toEqual([]);
    expect(calls).toHaveLength(2);

    calls = [];
    mockRpc([gatewayDown]);
    await expect(call('eth_getLogs', [{}])).rejects.toMatchObject({ chainSoftFail: true });
    expect(calls).toHaveLength(2);
  });

  it('a DETERMINISTIC failure (HTTP 400) propagates on the FIRST attempt — no retry, never chainSoftFail', async () => {
    mockRpc([{ status: 400, body: {} }]);
    await expect(call('eth_getLogs', [{}])).rejects.not.toMatchObject({ chainSoftFail: true });
    expect(calls).toHaveLength(1); // no retry attempted
  });

  it('a deterministic JSON-RPC error (not rate-limit-shaped) propagates on the first attempt, never soft', async () => {
    mockRpc([{ status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid params' } } }]);
    await expect(call('eth_getLogs', [{}])).rejects.not.toMatchObject({ chainSoftFail: true });
    expect(calls).toHaveLength(1);
  });

  it('the exact production "too many logs" error on eth_getLogs carries tooManyLogsError, and is never soft-failed', async () => {
    mockRpc([{ status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'logs matched exceeds 10000' } } }]);
    await expect(call('eth_getLogs', [{}])).rejects.toMatchObject({ tooManyLogsError: true });
    expect(calls).toHaveLength(1); // rpcCall itself never retries a deterministic failure
  });

  it('"too many logs" on a method OTHER than eth_getLogs does not carry tooManyLogsError (the halving retry is eth_getLogs-specific)', async () => {
    mockRpc([{ status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'logs matched exceeds 10000' } } }]);
    const err = (await call('eth_getBlockByNumber', ['0x1', false]).catch((e) => e)) as { tooManyLogsError?: boolean };
    expect(err.tooManyLogsError).toBeUndefined();
  });

  it('a transient failure (rate-limit-shaped JSON-RPC error) then a DETERMINISTIC failure on retry propagates the deterministic error, never softened', async () => {
    mockRpc([
      { status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'rate limit exceeded' } } },
      { status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid params' } } },
    ]);
    await expect(call('eth_getLogs', [{}])).rejects.not.toMatchObject({ chainSoftFail: true });
    expect(calls).toHaveLength(2);
  });

  it('a raw network-level failure (fetch() itself throws) is treated as transient', async () => {
    mockRpc([{ networkError: true }, { status: 200, body: { jsonrpc: '2.0', id: 1, result: '0x1' } }]);
    const result = await call('eth_blockNumber', []);
    expect(result).toBe('0x1');
    expect(calls).toHaveLength(2);
  });

  it('HTTP 403 (RH RPC WAF quirk, per this file\'s own U3 doc comment) is treated as transient, not deterministic', async () => {
    mockRpc([
      { status: 403, body: {} },
      { status: 200, body: { jsonrpc: '2.0', id: 1, result: '0x1' } },
    ]);
    const result = await call('eth_getLogs', [{}]);
    expect(result).toBe('0x1');
    expect(calls).toHaveLength(2);
  });

  it('calls RPC_URL (sanity: the mock is actually intercepting the real target)', async () => {
    mockRpc([{ status: 200, body: { jsonrpc: '2.0', id: 1, result: '0x1' } }]);
    await call('eth_blockNumber', []);
    expect(calls[0]).toBe(RPC_URL);
  });
});
