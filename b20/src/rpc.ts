/**
 * Base JSON-RPC for the finalized block and pinned state reads (logs come from HyperSync). Endpoints
 * rate-limit and may answer Cloudflare's egress with a challenge: one retry, then RpcRefused, and the
 * tick stops its RPC work.
 */
import { decodeFunctionResult, encodeFunctionData, numberToHex, parseAbi } from 'viem';
import type { StateFields } from './core/types.js';
import { MULTICALL3 } from './config.js';
import { realSleep, type Sleep } from './sleep.js';

export class RpcRefused extends Error {
  constructor(detail: string) {
    super(`Base RPC refused: ${detail}`);
    this.name = 'RpcRefused';
  }
}

const RETRY_DELAY_MS = 1_000;
/** Sub-calls per aggregate3: 25 tokens × 4 reads. */
const MULTICALL_TOKENS = 25;

const CHALLENGE = /challenge-platform|cf-chl|Just a moment/i;

let rpcId = 0;

async function post(rpcUrl: string, body: unknown, fetchFn: typeof fetch, sleep: Sleep): Promise<any> {
  let detail = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAY_MS);
    const res = await fetchFn(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    if (res.status === 429 || res.status === 403 || CHALLENGE.test(text)) {
      detail = `HTTP ${res.status}${CHALLENGE.test(text) ? ' (challenge page)' : ''}`;
      continue;
    }
    if (!res.ok) throw new Error(`Base RPC HTTP ${res.status}`);
    return JSON.parse(text);
  }
  throw new RpcRefused(detail);
}

async function call(rpcUrl: string, method: string, params: unknown[], fetchFn: typeof fetch, sleep: Sleep): Promise<any> {
  const out = await post(rpcUrl, { jsonrpc: '2.0', id: ++rpcId, method, params }, fetchFn, sleep);
  if (out.error) throw new Error(`${method}: ${out.error.message ?? JSON.stringify(out.error)}`);
  return out.result;
}

/** A block's number and time, by number or the 'finalized' tag. */
export async function blockAt(rpcUrl: string, tag: 'finalized' | number, fetchFn: typeof fetch, sleep: Sleep = realSleep): Promise<{ number: number; timestamp: number }> {
  const b = await call(rpcUrl, 'eth_getBlockByNumber', [tag === 'finalized' ? tag : numberToHex(tag), false], fetchFn, sleep);
  if (!b) throw new Error(`block ${tag} not found`);
  return { number: Number(BigInt(b.number)), timestamp: Number(BigInt(b.timestamp)) };
}

export const finalizedBlock = (rpcUrl: string, fetchFn: typeof fetch, sleep: Sleep = realSleep) => blockAt(rpcUrl, 'finalized', fetchFn, sleep);

export const STATE_ABI = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
]);
const STATE_FNS = ['totalSupply', 'uiMultiplier', 'newUIMultiplier', 'effectiveAt'] as const;
export const MC_ABI = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])']);

/** The four state reads per token at `block`, through Multicall3; a token with any failed read is an Error. */
export async function readState(rpcUrl: string, tokens: readonly string[], block: number, fetchFn: typeof fetch, sleep: Sleep = realSleep): Promise<Map<string, StateFields | Error>> {
  const out = new Map<string, StateFields | Error>();
  for (let i = 0; i < tokens.length; i += MULTICALL_TOKENS) {
    const chunk = tokens.slice(i, i + MULTICALL_TOKENS);
    const calls = chunk.flatMap((t) => STATE_FNS.map((fn) => ({ target: t as `0x${string}`, allowFailure: true, callData: encodeFunctionData({ abi: STATE_ABI, functionName: fn }) })));
    const data = await call(rpcUrl, 'eth_call', [{ to: MULTICALL3, data: encodeFunctionData({ abi: MC_ABI, functionName: 'aggregate3', args: [calls] }) }, numberToHex(block)], fetchFn, sleep);
    const results = decodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', data }) as readonly { success: boolean; returnData: `0x${string}` }[];
    chunk.forEach((t, j) => {
      const reads = STATE_FNS.map((fn, k) => {
        const r = results[j * STATE_FNS.length + k];
        if (!r?.success || r.returnData === '0x') return null;
        return decodeFunctionResult({ abi: STATE_ABI, functionName: fn, data: r.returnData }) as bigint;
      });
      if (reads.some((v) => v === null)) {
        out.set(t, new Error(`state read failed for ${t} at block ${block}`));
        return;
      }
      const [supply, ui, next, effective] = reads as bigint[];
      out.set(t, { total_supply: String(supply), ui_multiplier: String(ui), new_ui_multiplier: String(next), effective_at: Number(effective) });
    });
  }
  return out;
}
