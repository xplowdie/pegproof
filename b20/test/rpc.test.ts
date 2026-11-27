import { describe, it, expect } from 'vitest';
import { encodeAbiParameters, encodeFunctionResult, parseAbi } from 'viem';
import { finalizedBlock, readState, RpcRefused } from '../src/rpc.js';

const RPC = 'https://rpc.example';
const T1 = '0xb20000000000000000000078ee7ce2fe4908108c';
const T2 = '0xb200000000000000000000c2e324d24d7eecd1fb';
const hex = (n: number | bigint) => '0x' + n.toString(16);

const MC_ABI = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])']);
const u256 = (v: bigint) => encodeAbiParameters([{ type: 'uint256' }], [v]);

type Handler = (req: any) => unknown;
function fakeRpc(handler: Handler, calls: any[] = []): typeof fetch {
  return (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body));
    calls.push(req);
    const out = handler(req);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

describe('Base RPC client', () => {
  it('finalizedBlock reads number and timestamp', async () => {
    const f = fakeRpc((r) => ({ jsonrpc: '2.0', id: r.id, result: { number: hex(53851397), timestamp: hex(1790000000) } }));
    expect(await finalizedBlock(RPC, f)).toEqual({ number: 53851397, timestamp: 1790000000 });
  });

  it('readState decodes the four reads per token through Multicall3', async () => {
    const calls: any[] = [];
    const f = fakeRpc((r) => {
      const results = [
        { success: true, returnData: u256(672040361951n) },
        { success: true, returnData: u256(10n ** 18n) },
        { success: true, returnData: u256(2n * 10n ** 18n) },
        { success: true, returnData: u256(1790000600n) },
        { success: false, returnData: '0x' },
        { success: true, returnData: u256(10n ** 18n) },
        { success: true, returnData: u256(10n ** 18n) },
        { success: true, returnData: u256(0n) },
      ];
      return { jsonrpc: '2.0', id: r.id, result: encodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', result: results as any }) };
    }, calls);
    const state = await readState(RPC, [T1, T2], 53851397, f);
    expect(state.get(T1)).toEqual({ total_supply: '672040361951', ui_multiplier: '1000000000000000000', new_ui_multiplier: '2000000000000000000', effective_at: 1790000600 });
    expect(state.get(T2)).toBeInstanceOf(Error);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('eth_call');
    expect(calls[0].params[1]).toBe(hex(53851397));
  });

  it('readState keeps one call under 100 sub-calls', async () => {
    const calls: any[] = [];
    const tokens = Array.from({ length: 30 }, (_, i) => '0xb2' + i.toString(16).padStart(38, '0'));
    const f = fakeRpc((r) => {
      const results = Array.from({ length: 100 }, () => ({ success: true, returnData: u256(1n) }));
      return { jsonrpc: '2.0', id: r.id, result: encodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', result: results as any }) };
    }, calls);
    await readState(RPC, tokens, 1, f);
    expect(calls).toHaveLength(2);
  });

  it('a 429 is retried once, then RpcRefused', async () => {
    const calls: any[] = [];
    const f = fakeRpc(() => new Response('slow down', { status: 429 }), calls);
    await expect(finalizedBlock(RPC, f)).rejects.toBeInstanceOf(RpcRefused);
    expect(calls).toHaveLength(2);
  });

  it('a Cloudflare challenge body is RpcRefused after one retry', async () => {
    const calls: any[] = [];
    const f = fakeRpc(() => new Response('<html><script src="/cdn-cgi/challenge-platform/x"></script></html>', { status: 200 }), calls);
    await expect(finalizedBlock(RPC, f)).rejects.toBeInstanceOf(RpcRefused);
    expect(calls).toHaveLength(2);
  });
});
