import { describe, it, expect, beforeEach, afterEach } from 'vitest';

/**
 * fetchChunk's halving retry — the client-side counterpart to
 * index.ts's `resolveChunkSize`/`?max_blocks=` (collector/test/ingest-relay.test.ts covers the
 * server side). `fetchChunk` internally calls `callWorker`, which reads `WORKER_URL`/
 * `DEBUG_TRIGGER_TOKEN` from `process.env` at MODULE LOAD TIME — so this file sets them and
 * imports the module DYNAMICALLY (never a static top-level import), relying on vitest's
 * per-test-file module isolation to give this file its own fresh module instance. Every other
 * ingest-relay.mjs test (registry/test/ingest-relay.test.ts) uses a static import instead,
 * because it never needs WORKER_URL/TOKEN — this is the one exception, isolated into its own file
 * specifically so it never contaminates (or is contaminated by) that file's already-evaluated
 * module instance.
 */

const WORKER_URL = 'https://worker.test';
const TOKEN = 'ingest-relay-fetch-chunk-test-token';
process.env.WORKER_URL = WORKER_URL;
process.env.DEBUG_TRIGGER_TOKEN = TOKEN;

const { fetchChunk } = await import('../../collector/scripts/ingest-relay.mjs');

const RPC_URL_DEFAULT = 'https://rpc.mainnet.chain.robinhood.com';

function baseNext(overrides: Partial<{ fromBlock: string; toBlock: string }> = {}) {
  return {
    upToDate: false as const,
    fromBlock: '1000001',
    toBlock: '1006000', // 6000-block chunk
    anchor: { number: '2000000', hash: '0xanchor' },
    addresses: ['0xaaaa000000000000000000000000000000000a'],
    queries: [['0xtransfer', '0xzero']],
    discoveryQuery: null,
    ...overrides,
  };
}

describe('fetchChunk halving retry', () => {
  let originalFetch: typeof fetch;
  let calls: string[];

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    calls = [];
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /**
   * `rpcResponses`: queue of responses for calls to RPC_URL (eth_getLogs/eth_getBlockByNumber),
   * consumed in order, last one repeats. `workerResponses`: map of exact request URL (including
   * query string) -> response body for calls to WORKER_URL.
   */
  function installMock(rpcResponses: Array<{ error?: { code: number; message: string } } | { result: unknown }>, workerResponses: Record<string, unknown>) {
    let rpcIndex = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      calls.push(url);
      if (url.startsWith(RPC_URL_DEFAULT)) {
        const r = rpcResponses[Math.min(rpcIndex, rpcResponses.length - 1)];
        rpcIndex += 1;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...r }), { status: 200 });
      }
      if (url.startsWith(WORKER_URL)) {
        const body = workerResponses[url];
        if (body === undefined) throw new Error(`unmocked worker URL in test: ${url}`);
        return new Response(JSON.stringify(body), { status: 200 });
      }
      throw new Error(`unmocked fetch target in test: ${url}`);
    }) as typeof fetch;
  }

  it('a too-many-logs error on the first attempt retries once with max_blocks=half, and returns the SMALLER next', async () => {
    const next = baseNext(); // 1_000_001..1_006_000 -> size 6000, half = 3000
    const halvedNext = baseNext({ fromBlock: '1000001', toBlock: '1003000' });

    installMock(
      [
        { error: { code: -32005, message: 'logs matched exceeds 10000' } }, // original eth_getLogs -- fails
        { result: [] }, // halved eth_getLogs -- succeeds
        { result: { hash: '0xhalvedblockhash' } }, // halved eth_getBlockByNumber (toBlock != anchor.number)
      ],
      { [`${WORKER_URL}/__ingest/next?max_blocks=3000`]: halvedNext }
    );

    const result = await fetchChunk(next);
    expect(result.logs).toEqual([]);
    expect(result.toBlockHash).toBe('0xhalvedblockhash');
    expect(result.next).toEqual(halvedNext);
    expect(calls).toContain(`${WORKER_URL}/__ingest/next?max_blocks=3000`);
  });

  it('propagates the error unchanged when it is NOT a too-many-logs error (no halving attempted)', async () => {
    const next = baseNext();
    installMock([{ error: { code: -32602, message: 'invalid params' } }], {});

    const err = await fetchChunk(next).catch((e) => e);
    expect(err.message).toMatch(/invalid params/);
    expect(err.tooManyLogsError).toBeUndefined();
    // no worker call at all -- only the one failed RPC call
    expect(calls).toEqual([RPC_URL_DEFAULT]);
  });

  it('a chunk already of size 1 throws the ORIGINAL error with no halving attempt (nothing left to halve)', async () => {
    const next = baseNext({ fromBlock: '1000001', toBlock: '1000001' }); // size 1
    installMock([{ error: { code: -32005, message: 'logs matched exceeds 10000' } }], {});

    await expect(fetchChunk(next)).rejects.toMatchObject({ tooManyLogsError: true });
    expect(calls).toEqual([RPC_URL_DEFAULT]); // no worker call attempted
  });

  it('if the halved retry ALSO fails, the failure propagates (no further, recursive halving)', async () => {
    const next = baseNext();
    const halvedNext = baseNext({ toBlock: '1003000' });
    installMock(
      [
        { error: { code: -32005, message: 'logs matched exceeds 10000' } }, // first attempt
        { error: { code: -32005, message: 'logs matched exceeds 10000' } }, // halved retry, still fails
      ],
      { [`${WORKER_URL}/__ingest/next?max_blocks=3000`]: halvedNext }
    );

    await expect(fetchChunk(next)).rejects.toMatchObject({ tooManyLogsError: true });
    // exactly one worker call (the halving GET) -- no SECOND halving attempt off the retry's own failure
    expect(calls.filter((u) => u.startsWith(WORKER_URL))).toHaveLength(1);
  });

  it('if the cursor moved between the two GETs (retry reports upToDate), the ORIGINAL error is thrown instead of silently treating it as success', async () => {
    const next = baseNext();
    installMock(
      [{ error: { code: -32005, message: 'logs matched exceeds 10000' } }],
      { [`${WORKER_URL}/__ingest/next?max_blocks=3000`]: { upToDate: true, cursor: 2_000_000 } }
    );

    await expect(fetchChunk(next)).rejects.toMatchObject({ tooManyLogsError: true });
  });

  it('a successful fetch (no error at all) never attempts the worker halving GET', async () => {
    const next = baseNext();
    installMock([{ result: [] }, { result: { hash: '0xrealblockhash' } }], {});
    const result = await fetchChunk(next);
    expect(result.next).toBe(next); // the ORIGINAL next, unchanged -- no halving occurred
    expect(result.toBlockHash).toBe('0xrealblockhash');
    expect(calls.some((u) => u.startsWith(WORKER_URL))).toBe(false);
  });

  // The backfill lane reuses fetchChunk: its retry must ask the lane's own route, or it
  // would fetch the live cursor's range and post it to /__backfill, which answers 409 forever.
  it('a backfill chunk\'s too-many-logs retry asks /__backfill/next for half the range', async () => {
    const next = { ...baseNext({ fromBlock: '5000', toBlock: '54999' }), anchor: { number: '54999', hash: null }, lane: 'backfill', tokenId: 7 };
    const halvedNext = { ...next, toBlock: '29999', anchor: { number: '29999', hash: null } };
    installMock(
      [{ error: { code: -32005, message: 'logs matched exceeds 10000' } }, { result: [] }],
      { [`${WORKER_URL}/__backfill/next?max_blocks=25000`]: halvedNext }
    );
    const result = await fetchChunk(next, '/__backfill/next');
    expect(result.next).toEqual(halvedNext);
    expect(result.toBlockHash).toBeNull();
    expect(calls.filter((u) => u.startsWith(WORKER_URL))).toEqual([`${WORKER_URL}/__backfill/next?max_blocks=25000`]);
  });

  it('a backfill retry that finds the lane idle throws the original error', async () => {
    const next = { ...baseNext({ fromBlock: '5000', toBlock: '54999' }), anchor: { number: '54999', hash: null } };
    installMock([{ error: { code: -32005, message: 'logs matched exceeds 10000' } }], {
      [`${WORKER_URL}/__backfill/next?max_blocks=25000`]: { idle: true, reason: 'nothing-queued' },
    });
    await expect(fetchChunk(next, '/__backfill/next')).rejects.toThrow(/exceeds 10000/);
  });
});
