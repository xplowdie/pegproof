import { describe, it, expect, beforeEach, afterEach } from 'vitest';

/**
 * The relay's backfill lane (history-backfill.ts serves it): ask /__backfill/next, fetch the chunk
 * from the RPC, post it to /__backfill. callWorker reads WORKER_URL/DEBUG_TRIGGER_TOKEN and the
 * pace reads PACE_MS at module load, so this file sets them and imports the module dynamically, as
 * ingest-relay-fetch-chunk.test.ts does. The lane never throws: every stop is a returned reason.
 */
const WORKER_URL = 'https://worker.test';
const TOKEN = 'ingest-relay-backfill-lane-test-token';
process.env.WORKER_URL = WORKER_URL;
process.env.DEBUG_TRIGGER_TOKEN = TOKEN;
process.env.PACE_MS = '0';

const { backfillLane } = await import('../../collector/scripts/ingest-relay.mjs');

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const TOKEN_ADDR = '0x00000000000000000000000000000000000000aa';
const chunk = (from: string, to: string) => ({
  upToDate: false,
  lane: 'backfill',
  tokenId: 7,
  fromBlock: from,
  toBlock: to,
  anchor: { number: to, hash: null },
  addresses: [TOKEN_ADDR],
  queries: [['0xt', '0xz'], ['0xt', null, '0xz']],
  discoveryQuery: null,
});
const IDLE = { idle: true, reason: 'nothing-queued' };

type WorkerAnswer = { status: number; body: unknown };

describe('backfillLane', () => {
  let originalFetch: typeof fetch;
  let workerCalls: Array<{ method: string; url: string; body: any }>;
  let rpcCalls: Array<{ method: string; params: any }>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    workerCalls = [];
    rpcCalls = [];
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** `worker`: answers in order (the last repeats); `rpc`: a function of the JSON-RPC call. */
  function install(worker: WorkerAnswer[], rpc: (method: string, params: any) => { result?: unknown; error?: { code: number; message: string } } = () => ({ result: [] })) {
    let w = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      if (url.startsWith(RPC)) {
        const call = JSON.parse(String(init?.body));
        rpcCalls.push({ method: call.method, params: call.params });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: call.id ?? 1, ...rpc(call.method, call.params) }), { status: 200 });
      }
      if (url.startsWith(WORKER_URL)) {
        workerCalls.push({ method: init?.method ?? 'GET', url: url.slice(WORKER_URL.length), body: init?.body ? JSON.parse(String(init.body)) : null });
        const a = worker[Math.min(w, worker.length - 1)]!;
        w += 1;
        return new Response(JSON.stringify(a.body), { status: a.status });
      }
      throw new Error(`unmocked fetch target in test: ${url}`);
    }) as typeof fetch;
  }

  it('idle stops before any RPC call', async () => {
    install([{ status: 200, body: IDLE }]);
    expect(await backfillLane(5)).toEqual({ chunksSent: 0, inserted: 0, stop: 'idle: nothing-queued' });
    expect(rpcCalls).toEqual([]);
  });

  it('a worker without the route (404) stops quietly', async () => {
    install([{ status: 404, body: '' }]);
    expect((await backfillLane(5)).stop).toBe('the worker has no backfill lane (404)');
  });

  it("one chunk: the token's logs from every query are posted with its tokenId and range, and no block hash is read", async () => {
    install(
      [
        { status: 200, body: chunk('5000', '54999') },
        { status: 200, body: { inserted: 2, nextBlock: '55000', done: false } },
        { status: 200, body: IDLE },
      ],
      (method, params) => ({ result: method === 'eth_getLogs' ? [{ q: params[0].topics.length }] : null })
    );
    expect(await backfillLane(5)).toEqual({ chunksSent: 1, inserted: 2, stop: 'idle: nothing-queued' });
    expect(rpcCalls.map((c) => c.method)).toEqual(['eth_getLogs', 'eth_getLogs']);
    expect(rpcCalls[0]!.params[0]).toMatchObject({ address: [TOKEN_ADDR], fromBlock: '0x1388', toBlock: '0xd6d7' });
    expect(workerCalls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /__backfill/next', 'POST /__backfill', 'GET /__backfill/next']);
    expect(workerCalls[1]!.body).toEqual({ tokenId: 7, fromBlock: '5000', toBlock: '54999', logs: [{ q: 2 }, { q: 3 }] });
  });

  it('400 with retryMaxBlocks asks the next chunk with that max_blocks', async () => {
    install([
      { status: 200, body: chunk('5000', '54999') },
      { status: 400, body: { error: 'too many logs: max 500 per chunk', retryMaxBlocks: '25000' } },
      { status: 200, body: IDLE },
    ]);
    await backfillLane(5);
    expect(workerCalls[2]!.url).toBe('/__backfill/next?max_blocks=25000');
  });

  // The worker refuses an oversized body before it can read the range, so the lane halves its own.
  it("400 'body too large' asks the next chunk with half the posted span", async () => {
    install([
      { status: 200, body: chunk('5000', '54999') },
      { status: 400, body: { error: 'body too large' } },
      { status: 200, body: IDLE },
    ]);
    await backfillLane(5);
    expect(workerCalls[2]!.url).toBe('/__backfill/next?max_blocks=25000');
  });

  it("400 'body too large' on a one-block chunk stops the lane", async () => {
    install([
      { status: 200, body: chunk('5000', '5000') },
      { status: 400, body: { error: 'body too large' } },
    ]);
    expect((await backfillLane(5)).stop).toMatch(/^POST \/__backfill returned 400/);
    expect(workerCalls.map((c) => c.method)).toEqual(['GET', 'POST']);
  });

  it('409 stale re-asks', async () => {
    install([
      { status: 200, body: chunk('5000', '54999') },
      { status: 409, body: { stale: true, nextBlock: '55000', state: 'queued' } },
      { status: 200, body: IDLE },
    ]);
    const result = await backfillLane(5);
    expect(result).toEqual({ chunksSent: 0, inserted: 0, stop: 'idle: nothing-queued' });
    expect(workerCalls.map((c) => c.url)).toEqual(['/__backfill/next', '/__backfill', '/__backfill/next']);
  });

  it('an RPC failure stops the lane without throwing', async () => {
    install([{ status: 200, body: chunk('5000', '54999') }], () => ({ error: { code: -32000, message: 'header not found' } }));
    const result = await backfillLane(5);
    expect(result.chunksSent).toBe(0);
    expect(result.stop).toMatch(/^RPC: .*header not found/);
    expect(workerCalls.map((c) => c.method)).toEqual(['GET']);
  });

  it('any other worker answer stops the lane', async () => {
    install([{ status: 200, body: chunk('5000', '54999') }, { status: 500, body: { error: 'boom' } }]);
    expect((await backfillLane(5)).stop).toMatch(/^POST \/__backfill returned 500/);
  });

  it('stops after maxChunks', async () => {
    install([
      { status: 200, body: chunk('5000', '54999') },
      { status: 200, body: { inserted: 0, nextBlock: '55000', done: false } },
      { status: 200, body: chunk('55000', '104999') },
      { status: 200, body: { inserted: 0, nextBlock: '105000', done: false } },
    ]);
    expect(await backfillLane(2)).toEqual({ chunksSent: 2, inserted: 0, stop: 'chunk limit (2) reached' });
  });
});
