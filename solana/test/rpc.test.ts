import { getMints, getNewSignatures, getTx, redact, rpcCall, RpcError, RpcRefused, type RpcClient } from '../src/rpc.js';

type Handler = (req: { method: string; params: any[]; id: number }) => unknown;

function client(handler: Handler, opts: { calls?: any[]; sleeps?: number[]; paceMs?: number } = {}): RpcClient & { fetchCount: () => number } {
  let n = 0;
  const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    n++;
    const req = JSON.parse(String(init?.body));
    opts.calls?.push(req);
    const out = handler(req);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200 });
  }) as typeof fetch;
  return { url: 'https://rpc.example/?api-key=SECRET', fetchFn, sleep: async (ms) => void opts.sleeps?.push(ms), paceMs: opts.paceMs ?? 120, fetchCount: () => n };
}

const mints = Array.from({ length: 205 }, (_, i) => `Mint${String(i).padStart(3, '0')}`);

describe('Solana JSON-RPC client', () => {
  it('splits 205 mints into 3 calls of at most 100 and keeps input order', async () => {
    const calls: any[] = [];
    const c = client((r) => ({ jsonrpc: '2.0', id: r.id, result: { context: { slot: 10 }, value: r.params[0].map((m: string) => ({ owner: 'o', data: { parsed: { info: { tag: m } } } })) } }), { calls });
    const out = await getMints(c, mints);
    expect(calls.map((p) => p.params[0].length)).toEqual([100, 100, 5]);
    expect(calls[0].params[1]).toEqual({ encoding: 'jsonParsed', commitment: 'confirmed' });
    expect(out.accounts.map((a: any) => a?.data.parsed.info.tag)).toEqual(mints);
  });

  it('reports the lowest slot of the chunks', async () => {
    const slots = [10, 12, 11];
    const c = client((r) => ({ jsonrpc: '2.0', id: r.id, result: { context: { slot: slots.shift() }, value: r.params[0].map(() => null) } }));
    expect((await getMints(c, mints)).slot).toBe(10);
  });

  it('keeps a null account as null', async () => {
    const c = client((r) => ({ jsonrpc: '2.0', id: r.id, result: { context: { slot: 1 }, value: [null] } }));
    expect((await getMints(c, ['Gone'])).accounts).toEqual([null]);
  });

  it('waits paceMs before every call', async () => {
    const sleeps: number[] = [];
    const c = client((r) => ({ jsonrpc: '2.0', id: r.id, result: { context: { slot: 1 }, value: r.params[0].map(() => null) } }), { sleeps });
    await getMints(c, mints);
    expect(sleeps.filter((ms) => ms === 120)).toHaveLength(3);
  });

  it('retries once on 429, then throws RpcRefused', async () => {
    const c = client(() => new Response('slow down', { status: 429 }));
    await expect(getMints(c, ['a'])).rejects.toBeInstanceOf(RpcRefused);
    expect(c.fetchCount()).toBe(2);
  });

  it('a challenge page counts as a refusal', async () => {
    const c = client(() => new Response('<html>Just a moment...</html>', { status: 200 }));
    await expect(rpcCall(c, 'getSlot', [])).rejects.toBeInstanceOf(RpcRefused);
  });

  it('a JSON answer that mentions a challenge phrase is an answer, not a refusal', async () => {
    const c = client((r) => ({ jsonrpc: '2.0', id: r.id, result: [{ signature: 's', slot: 1, blockTime: 1, err: null, memo: 'Just a moment cf-chl challenge-platform' }] }));
    expect(await getNewSignatures(c, 'Key', null)).toHaveLength(1);
  });

  it('a JSON-RPC error is an RpcError with its code', async () => {
    const c = client((r) => ({ jsonrpc: '2.0', id: r.id, error: { code: -32015, message: 'Transaction version (1) is not supported' } }));
    const e = await rpcCall(c, 'getTransaction', []).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcError);
    expect((e as RpcError).code).toBe(-32015);
  });

  it('a JSON-RPC error names the method', async () => {
    const c = client((r) => ({ jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'boom' } }));
    await expect(rpcCall(c, 'getSlot', [])).rejects.toThrow('getSlot: boom');
  });

  it('getNewSignatures asks finalized, 1,000, until the cursor', async () => {
    const calls: any[] = [];
    const c = client((r) => ({ jsonrpc: '2.0', id: r.id, result: [{ signature: 's2', slot: 2, blockTime: 2, err: null }] }), { calls });
    expect(await getNewSignatures(c, 'Key', 's1')).toHaveLength(1);
    expect(calls[0].params).toEqual(['Key', { limit: 1000, commitment: 'finalized', until: 's1' }]);
    await getNewSignatures(c, 'Key', null);
    expect(calls[1].params).toEqual(['Key', { limit: 1000, commitment: 'finalized' }]);
    await getNewSignatures(c, 'Key', 's1', 's9');
    expect(calls[2].params).toEqual(['Key', { limit: 1000, commitment: 'finalized', until: 's1', before: 's9' }]);
  });

  it('getTx asks jsonParsed, version 0, finalized', async () => {
    const calls: any[] = [];
    const c = client((r) => ({ jsonrpc: '2.0', id: r.id, result: null }), { calls });
    expect(await getTx(c, 'sig')).toBeNull();
    expect(calls[0].params).toEqual(['sig', { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'finalized' }]);
  });

  it('redact hides the URL and any api-key', () => {
    expect(redact('x https://h/?api-key=SECRET y', ['https://h/?api-key=SECRET'])).toBe('x [rpc] y');
    expect(redact('api-key=abc', [])).toBe('[rpc]');
  });

  it('an HTTP error does not leak the URL', async () => {
    const c = client(() => new Response('bad', { status: 500 }));
    const err = await rpcCall(c, 'getSlot', []).catch((e: Error) => e);
    expect(String(err)).not.toContain('SECRET');
  });
});
