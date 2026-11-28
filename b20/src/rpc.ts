/**
 * Base JSON-RPC for the finalized block and pinned state reads (logs come from HyperSync). Endpoints
 * rate-limit and may answer Cloudflare's egress with a challenge: one retry, then RpcRefused, and the
 * tick stops its RPC work.
 */
import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, numberToHex, parseAbi } from 'viem';
import type { StateFields } from './core/types.js';
import { MULTICALL3, SUPPLY_MANAGER } from './config.js';
import { realSleep, type Sleep } from './sleep.js';

export class RpcRefused extends Error {
  constructor(detail: string) {
    super(`Base RPC refused: ${detail}`);
    this.name = 'RpcRefused';
  }
}

const RETRY_DELAY_MS = 1_000;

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

/** One aggregate3 eth_call per 100 sub-calls at `block` (every reader's calls fit evenly: 4 or 2 per
 * item), each sub-call allowed to fail; every result in order. */
const MAX_SUBCALLS = 100;
async function aggregate3(
  rpcUrl: string,
  calls: readonly { target: `0x${string}`; callData: `0x${string}` }[],
  block: number,
  fetchFn: typeof fetch,
  sleep: Sleep
): Promise<{ success: boolean; returnData: `0x${string}` }[]> {
  const out: { success: boolean; returnData: `0x${string}` }[] = [];
  for (let i = 0; i < calls.length; i += MAX_SUBCALLS) {
    const chunk = calls.slice(i, i + MAX_SUBCALLS).map((c) => ({ ...c, allowFailure: true }));
    const data = await call(rpcUrl, 'eth_call', [{ to: MULTICALL3, data: encodeFunctionData({ abi: MC_ABI, functionName: 'aggregate3', args: [chunk] }) }, numberToHex(block)], fetchFn, sleep);
    out.push(...(decodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', data }) as readonly { success: boolean; returnData: `0x${string}` }[]));
  }
  return out;
}

/** A sub-call's uint256, or null when it failed or answered nothing. */
const uintOf = (r: { success: boolean; returnData: `0x${string}` } | undefined): bigint | null =>
  !r?.success || r.returnData === '0x' ? null : decodeAbiParameters([{ type: 'uint256' }], r.returnData)[0];

/** The four state reads per token at `block`, through Multicall3; a token with any failed read is an Error. */
export async function readState(rpcUrl: string, tokens: readonly string[], block: number, fetchFn: typeof fetch, sleep: Sleep = realSleep): Promise<Map<string, StateFields | Error>> {
  const calls = tokens.flatMap((t) => STATE_FNS.map((fn) => ({ target: t as `0x${string}`, callData: encodeFunctionData({ abi: STATE_ABI, functionName: fn }) })));
  const results = await aggregate3(rpcUrl, calls, block, fetchFn, sleep);
  const out = new Map<string, StateFields | Error>();
  tokens.forEach((t, j) => {
    const reads = STATE_FNS.map((_, k) => uintOf(results[j * STATE_FNS.length + k]));
    if (reads.some((v) => v === null)) {
      out.set(t, new Error(`state read failed for ${t} at block ${block}`));
      return;
    }
    const [supply, ui, next, effective] = reads as bigint[];
    out.set(t, { total_supply: String(supply), ui_multiplier: String(ui), new_ui_multiplier: String(next), effective_at: Number(effective) });
  });
  return out;
}

/** The supply manager's views of a minter's allowance: how much it can mint now (with the refill
 * since it was last set) and the configured maximum per interval. */
export const ALLOWANCE_ABI = parseAbi([
  'function estimatedAllowance(address token, address caller) view returns (uint256)',
  'function maxAllowances(address token, address caller) view returns (uint256)',
]);
const ALLOWANCE_FNS = ['estimatedAllowance', 'maxAllowances'] as const;

/** The one key for a (token, caller) pair, in lowercase: the reads, the stored rows and the tick use it. */
export const pairKey = (p: { token: string; caller: string }): string => `${p.token.toLowerCase()}|${p.caller.toLowerCase()}`;

/** Each (token, caller) pair's allowance at `block`, keyed by pairKey; a pair whose sub-call failed
 * maps to an Error, the others still decode. */
export async function readAllowances(
  rpcUrl: string,
  pairs: readonly { token: string; caller: string }[],
  block: number,
  fetchFn: typeof fetch,
  sleep: Sleep = realSleep
): Promise<Map<string, { available: string; max: string } | Error>> {
  const calls = pairs.flatMap((p) =>
    ALLOWANCE_FNS.map((fn) => ({
      target: SUPPLY_MANAGER as `0x${string}`,
      callData: encodeFunctionData({ abi: ALLOWANCE_ABI, functionName: fn, args: [p.token as `0x${string}`, p.caller as `0x${string}`] }),
    }))
  );
  const results = await aggregate3(rpcUrl, calls, block, fetchFn, sleep);
  const out = new Map<string, { available: string; max: string } | Error>();
  pairs.forEach((p, j) => {
    const [available, max] = ALLOWANCE_FNS.map((_, k) => uintOf(results[j * ALLOWANCE_FNS.length + k]));
    out.set(pairKey(p), available == null || max == null ? new Error(`allowance read failed for ${pairKey(p)} at block ${block}`) : { available: String(available), max: String(max) });
  });
  return out;
}
